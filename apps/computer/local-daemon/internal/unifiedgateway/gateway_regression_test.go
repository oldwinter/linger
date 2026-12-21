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

func startGatewayForTest(t *testing.T, opts Options) (*Service, string, string) {
	t.Helper()
	if opts.StateDirectory == "" {
		opts.StateDirectory = t.TempDir()
	}
	port := freeLoopbackPort(t)
	svc, err := NewService(opts)
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig port: %v", err)
	}
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()
	return svc, fmt.Sprintf("http://127.0.0.1:%d", port), key
}

// TestP01SharedBaseURLHiddenModelIsolationAndAmbiguity verifies that multiple
// models sharing one oMLX BaseURL remain strictly isolated across all three
// protocols, hidden models cannot be reached via another exposed model, and
// ambiguous model identifiers fail closed.
func TestP01SharedBaseURLHiddenModelIsolationAndAmbiguity(t *testing.T) {
	var seenModels []string
	var seenMu sync.Mutex
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		m, _ := body["model"].(string)
		seenMu.Lock()
		seenModels = append(seenModels, m)
		seenMu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "c-shared",
			"object":  "chat.completion",
			"created": 1700000000,
			"model":   m,
			"choices": []map[string]any{{
				"index":         0,
				"message":       map[string]any{"role": "assistant", "content": "served-by:" + m},
				"finish_reason": "stop",
			}},
			"usage": map[string]any{"prompt_tokens": 5, "completion_tokens": 5, "total_tokens": 10},
		})
	}))
	defer upstream.Close()

	sharedURL := upstream.URL + "/v1"
	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:             "alpha",
				Name:           "Alpha Hidden",
				PiModel:        "localmodels-lib-alpha/served-alpha",
				State:          "loaded",
				Engine:         "omlx",
				BaseURL:        sharedURL,
				ServedModel:    "served-alpha",
				MaxConcurrency: 2,
				Installed:      true,
			},
			{
				ID:             "beta",
				Name:           "Beta Exposed",
				PiModel:        "localmodels-lib-beta/served-beta",
				State:          "loaded",
				Engine:         "omlx",
				BaseURL:        sharedURL,
				ServedModel:    "served-beta",
				MaxConcurrency: 2,
				Installed:      true,
			},
			{
				ID:             "dup-1",
				Name:           "Dup 1",
				PiModel:        "localmodels-lib-dup1/shared-alias",
				State:          "loaded",
				BaseURL:        sharedURL,
				ServedModel:    "shared-alias",
				MaxConcurrency: 1,
				Installed:      true,
			},
			{
				ID:             "dup-2",
				Name:           "Dup 2",
				PiModel:        "localmodels-lib-dup2/shared-alias",
				State:          "loaded",
				BaseURL:        sharedURL,
				ServedModel:    "shared-alias",
				MaxConcurrency: 1,
				Installed:      true,
			},
		},
	}

	svc, baseURL, key := startGatewayForTest(t, Options{Catalog: cat})
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"alpha": false, "beta": true},
	}); err != nil {
		t.Fatalf("hide alpha: %v", err)
	}

	call := func(path string, payload map[string]any) *http.Response {
		b, _ := json.Marshal(payload)
		req, _ := http.NewRequest(http.MethodPost, baseURL+path, bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		return resp
	}

	// Hidden alpha is rejected 404 across all 3 protocols.
	for _, tc := range []struct {
		path string
		body map[string]any
	}{
		{"/v1/chat/completions", map[string]any{"model": "alpha", "messages": []map[string]any{{"role": "user", "content": "hi"}}}},
		{"/v1/responses", map[string]any{"model": "alpha", "input": "hi"}},
		{"/v1/messages", map[string]any{"model": "alpha", "max_tokens": 64, "messages": []map[string]any{{"role": "user", "content": "hi"}}}},
	} {
		resp := call(tc.path, tc.body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("%s hidden alpha expected 404, got %d", tc.path, resp.StatusCode)
		}
	}

	// Exposed beta routes STRICTLY to served-beta across all 3 protocols.
	for _, tc := range []struct {
		path string
		body map[string]any
	}{
		{"/v1/chat/completions", map[string]any{"model": "beta", "messages": []map[string]any{{"role": "user", "content": "hi"}}}},
		{"/v1/responses", map[string]any{"model": "beta", "input": "hi"}},
		{"/v1/messages", map[string]any{"model": "beta", "max_tokens": 64, "messages": []map[string]any{{"role": "user", "content": "hi"}}}},
	} {
		resp := call(tc.path, tc.body)
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s beta expected 200, got %d: %s", tc.path, resp.StatusCode, raw)
		}
		if !strings.Contains(string(raw), "served-by:served-beta") {
			t.Fatalf("%s beta routed to wrong upstream model: %s", tc.path, raw)
		}
	}

	seenMu.Lock()
	for _, m := range seenModels {
		if m != "served-beta" {
			t.Fatalf("expected only served-beta upstream calls, saw %q", m)
		}
	}
	seenMu.Unlock()

	// Ambiguous alias shared by dup-1 and dup-2 fails closed with 400.
	resp := call("/v1/chat/completions", map[string]any{
		"model":    "shared-alias",
		"messages": []map[string]any{{"role": "user", "content": "hi"}},
	})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for ambiguous model alias, got %d", resp.StatusCode)
	}
}

// TestP02PortRebindStopAndClosePreemptionRace verifies that Stop() and Close()
// preempt an in-progress port rebind drain and NEVER allow a stopped or closed
// gateway to resurrect on either the old or new port.
func TestP02PortRebindStopAndClosePreemptionRace(t *testing.T) {
	for _, mode := range []string{"stop", "close"} {
		t.Run(mode, func(t *testing.T) {
			inFlight := make(chan struct{}, 1)
			releaseUpstream := make(chan struct{})
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.Copy(io.Discard, r.Body)
				select {
				case inFlight <- struct{}{}:
				default:
				}
				select {
				case <-r.Context().Done():
					return
				case <-releaseUpstream:
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
			}))
			defer upstream.Close()

			dir := t.TempDir()
			portA := freeLoopbackPort(t)
			portB := freeLoopbackPort(t)
			for portB == portA {
				portB = freeLoopbackPort(t)
			}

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
						MaxConcurrency: 2,
						Installed:      true,
					}},
				},
			})
			if err != nil {
				t.Fatalf("NewService: %v", err)
			}
			defer svc.Close(context.Background())

			if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &portA}); err != nil {
				t.Fatalf("set portA: %v", err)
			}
			if _, err := svc.Start(); err != nil {
				t.Fatalf("Start: %v", err)
			}
			key, _ := svc.SecretAPIKey()

			reqDone := make(chan struct{})
			go func() {
				defer close(reqDone)
				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", portA), strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hold"}]}`))
				req.Header.Set("Authorization", "Bearer "+key)
				resp, err := http.DefaultClient.Do(req)
				if err == nil && resp != nil {
					_, _ = io.ReadAll(resp.Body)
					_ = resp.Body.Close()
				}
			}()

			select {
			case <-inFlight:
			case <-time.After(2 * time.Second):
				t.Fatalf("in-flight request did not reach upstream")
			}

			// Trigger port rebind (enters graceful drain because request is in-flight).
			rebindDone := make(chan error, 1)
			go func() {
				_, uErr := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &portB})
				rebindDone <- uErr
			}()
			time.Sleep(40 * time.Millisecond)

			// Preempt drain with Stop or Close, then release upstream.
			if mode == "stop" {
				if snap, sErr := svc.Stop(context.Background()); sErr != nil {
					t.Fatalf("Stop: %v", sErr)
				} else if snap.Running || snap.Enabled {
					t.Fatalf("expected stopped snapshot, got %+v", snap)
				}
			} else {
				svc.Close(context.Background())
			}
			close(releaseUpstream)
			<-reqDone
			<-rebindDone

			snap := svc.Status(context.Background())
			if snap.Running {
				t.Fatalf("gateway resurrected after %s: %+v", mode, snap)
			}
			if mode == "stop" && snap.Enabled {
				t.Fatalf("expected enabled=false after Stop, got %+v", snap)
			}

			// Neither portA nor portB may accept connections.
			for _, p := range []int{portA, portB} {
				conn, dErr := net.DialTimeout("tcp4", fmt.Sprintf("127.0.0.1:%d", p), 100*time.Millisecond)
				if dErr == nil {
					_ = conn.Close()
					t.Fatalf("port %d is still accepting connections after %s", p, mode)
				}
			}
		})
	}
}

// TestP03UpstreamErrorsPrematureEOFLengthTruncationAndNullBody exercises all
// upstream error / truncation / malformed-frame / JSON-null invariants across
// Chat Completions, Responses, and Anthropic Messages.
func TestP03UpstreamErrorsPrematureEOFLengthTruncationAndNullBody(t *testing.T) {
	var behavior atomic.Value
	behavior.Store("normal")

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mode := behavior.Load().(string)
		flusher, _ := w.(http.Flusher)
		switch mode {
		case "sse_error_then_done":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, `data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"partial"}}]}`+"\n\n")
			_, _ = io.WriteString(w, `data: {"error":{"type":"server_error","code":"oom","message":"kv cache exhausted"}}`+"\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		case "premature_eof_with_partial_tool":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, `data: {"id":"c1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_cut","type":"function","function":{"name":"run_cmd","arguments":"{\"cmd\":\"ls"}}]}}]}`+"\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			// Return without [DONE] -> premature EOF!
		case "malformed_json_frame":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {not-valid-json\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		case "nonstream_length":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"c-len","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"cut off"},"finish_reason":"length"}],"usage":{"prompt_tokens":4,"completion_tokens":10,"total_tokens":14}}`)
		case "stream_length":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, `data: {"id":"c-len","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"cut off"},"finish_reason":"length"}]}`+"\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
		}
	}))
	defer upstream.Close()

	svc, baseURL, key := startGatewayForTest(t, Options{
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
	})

	postRaw := func(path, raw string) (int, string) {
		req, _ := http.NewRequest(http.MethodPost, baseURL+path, strings.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode, string(b)
	}

	// 1. JSON null / array / primitive request bodies return 400 (zero panic!).
	for _, path := range []string{"/v1/chat/completions", "/v1/responses", "/v1/messages"} {
		for _, bad := range []string{"null", "[]", `"hello"`, "123"} {
			status, _ := postRaw(path, bad)
			if status != http.StatusBadRequest {
				t.Fatalf("%s with body %s expected 400, got %d", path, bad, status)
			}
		}
	}

	// 2. Upstream SSE error frame followed by [DONE] -> error event, NO success completion!
	behavior.Store("sse_error_then_done")
	_, chatSSE := postRaw("/v1/chat/completions", `{"model":"m","stream":true,"messages":[{"role":"user","content":"hi"}]}`)
	if !strings.Contains(chatSSE, "kv cache exhausted") || strings.Contains(chatSSE, "data: [DONE]") {
		t.Fatalf("chat expected error event without [DONE], got:\n%s", chatSSE)
	}
	_, respSSE := postRaw("/v1/responses", `{"model":"m","stream":true,"input":"hi"}`)
	if !strings.Contains(respSSE, "event: response.failed") || !strings.Contains(respSSE, "kv cache exhausted") || strings.Contains(respSSE, "event: response.completed") {
		t.Fatalf("responses expected event: response.failed without response.completed, got:\n%s", respSSE)
	}
	_, anthSSE := postRaw("/v1/messages", `{"model":"m","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"hi"}]}`)
	if !strings.Contains(anthSSE, "event: error") || strings.Contains(anthSSE, "event: message_stop") {
		t.Fatalf("anthropic expected event: error without message_stop, got:\n%s", anthSSE)
	}

	// 3. Premature EOF mid-tool-call -> MUST NOT announce tool arguments done or success!
	behavior.Store("premature_eof_with_partial_tool")
	_, respEOF := postRaw("/v1/responses", `{"model":"m","stream":true,"input":"hi"}`)
	if strings.Contains(respEOF, "response.function_call_arguments.done") || strings.Contains(respEOF, "response.completed") || !strings.Contains(respEOF, "event: response.failed") {
		t.Fatalf("responses premature EOF leaked tool done or omitted response.failed:\n%s", respEOF)
	}
	_, anthEOF := postRaw("/v1/messages", `{"model":"m","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"hi"}]}`)
	if strings.Contains(anthEOF, "event: message_stop") || !strings.Contains(anthEOF, "event: error") {
		t.Fatalf("anthropic premature EOF emitted message_stop or omitted error:\n%s", anthEOF)
	}
	_, chatEOF := postRaw("/v1/chat/completions", `{"model":"m","stream":true,"messages":[{"role":"user","content":"hi"}]}`)
	if strings.Contains(chatEOF, "data: [DONE]") || !strings.Contains(chatEOF, `"error"`) {
		t.Fatalf("chat premature EOF emitted [DONE] or omitted error:\n%s", chatEOF)
	}

	// 4. Malformed JSON SSE frame -> error across all 3 protocols.
	behavior.Store("malformed_json_frame")
	for _, tc := range []struct {
		path string
		body string
	}{
		{"/v1/chat/completions", `{"model":"m","stream":true,"messages":[{"role":"user","content":"hi"}]}`},
		{"/v1/responses", `{"model":"m","stream":true,"input":"hi"}`},
		{"/v1/messages", `{"model":"m","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"hi"}]}`},
	} {
		_, sse := postRaw(tc.path, tc.body)
		if !strings.Contains(sse, "malformed JSON") {
			t.Fatalf("%s malformed JSON expected error frame, got:\n%s", tc.path, sse)
		}
	}

	// 5. Responses finish_reason=length maps to status=incomplete (non-stream & stream).
	behavior.Store("nonstream_length")
	code, respLenRaw := postRaw("/v1/responses", `{"model":"m","input":"hi"}`)
	if code != http.StatusOK {
		t.Fatalf("non-stream length expected 200, got %d: %s", code, respLenRaw)
	}
	var respLen map[string]any
	_ = json.Unmarshal([]byte(respLenRaw), &respLen)
	if respLen["status"] != "incomplete" {
		t.Fatalf("expected non-stream Responses status=incomplete, got %+v", respLen)
	}
	incDetails, _ := respLen["incomplete_details"].(map[string]any)
	if incDetails == nil || incDetails["reason"] != "max_output_tokens" {
		t.Fatalf("expected incomplete_details.reason=max_output_tokens, got %+v", respLen)
	}

	behavior.Store("stream_length")
	_, respStreamLen := postRaw("/v1/responses", `{"model":"m","stream":true,"input":"hi"}`)
	if !strings.Contains(respStreamLen, "event: response.incomplete") || strings.Contains(respStreamLen, "event: response.completed") {
		t.Fatalf("expected streaming Responses event: response.incomplete, got:\n%s", respStreamLen)
	}

	metrics := svc.Metrics()
	if metrics.ErrorRequests < 9 {
		t.Fatalf("expected failed stream requests to increment ErrorRequests, got %+v", metrics)
	}
}

// TestP12ConcurrentRotateAndPersistFailure proves concurrent RotateAPIKey and
// UpdateConfig stay disk-consistent under -race, and disk failures never leave
// memory diverged from disk.
func TestP12ConcurrentRotateAndPersistFailure(t *testing.T) {
	dir := t.TempDir()
	svc, err := NewService(Options{StateDirectory: dir})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			if idx%2 == 0 {
				if _, _, rErr := svc.RotateAPIKey(); rErr != nil {
					t.Errorf("RotateAPIKey %d: %v", idx, rErr)
				}
			} else {
				auto := idx%4 == 1
				if _, uErr := svc.UpdateConfig(context.Background(), ConfigPatch{AutoLoadIdle: &auto}); uErr != nil {
					t.Errorf("UpdateConfig %d: %v", idx, uErr)
				}
			}
		}(i)
	}
	wg.Wait()

	memKey, _ := svc.SecretAPIKey()
	diskSec, err := loadOrCreateSecret(dir, time.Now)
	if err != nil {
		t.Fatalf("reload secret from disk: %v", err)
	}
	if diskSec.APIKey != memKey {
		t.Fatalf("in-memory key %q diverged from disk key %q", memKey, diskSec.APIKey)
	}

	// On non-Windows non-root, simulate unwritable directory and verify fail-closed persistence.
	if runtime.GOOS != "windows" && os.Geteuid() != 0 {
		roDir := t.TempDir()
		roSvc, err := NewService(Options{StateDirectory: roDir})
		if err != nil {
			t.Fatalf("NewService roDir: %v", err)
		}
		defer roSvc.Close(context.Background())

		port := freeLoopbackPort(t)
		if _, err := roSvc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
			t.Fatalf("set port before chmod: %v", err)
		}
		if _, err := roSvc.Start(); err != nil {
			t.Fatalf("Start before chmod: %v", err)
		}
		origKey, _ := roSvc.SecretAPIKey()
		origAuto := roSvc.Config().AutoLoadIdle

		if err := os.Chmod(roDir, 0o500); err != nil {
			t.Fatalf("chmod 0500: %v", err)
		}
		defer func() { _ = os.Chmod(roDir, 0o700) }()

		if _, _, rErr := roSvc.RotateAPIKey(); rErr == nil {
			t.Fatalf("expected RotateAPIKey to fail on read-only dir")
		}
		if curKey, _ := roSvc.SecretAPIKey(); curKey != origKey {
			t.Fatalf("failed RotateAPIKey mutated in-memory key")
		}

		flipped := !origAuto
		if _, uErr := roSvc.UpdateConfig(context.Background(), ConfigPatch{AutoLoadIdle: &flipped}); !isGatewayErrCode(uErr, ErrCodePersistFailed) {
			t.Fatalf("expected %s on read-only UpdateConfig, got %v", ErrCodePersistFailed, uErr)
		}
		if roSvc.Config().AutoLoadIdle != origAuto {
			t.Fatalf("failed UpdateConfig mutated in-memory config")
		}

		// Stop MUST still shut down listeners even when disk write fails!
		snap, sErr := roSvc.Stop(context.Background())
		if !isGatewayErrCode(sErr, ErrCodePersistFailed) {
			t.Fatalf("expected %s on read-only Stop, got %v", ErrCodePersistFailed, sErr)
		}
		if snap.Running {
			t.Fatalf("expected Stop to shut down listener despite persist error")
		}
	}
}

// TestP13SecretFilePermissionsAndFormatFailClosed verifies that unsafe secret
// file permissions, symlinks, or invalid key formats are rejected fail-closed.
func TestP13SecretFilePermissionsAndFormatFailClosed(t *testing.T) {
	if runtime.GOOS != "windows" {
		// 1. Overly permissive 0644 secret file rejected fail-closed.
		dirPerm := t.TempDir()
		validKey, err := GenerateAPIKey()
		if err != nil {
			t.Fatalf("GenerateAPIKey: %v", err)
		}
		raw, _ := json.Marshal(Secret{Schema: SecretSchema, APIKey: validKey, RotatedAt: "2026-12-21T00:00:00Z"})
		if err := os.WriteFile(filepath.Join(dirPerm, SecretFileName), raw, 0o644); err != nil {
			t.Fatalf("write 0644 secret: %v", err)
		}
		if _, err := NewService(Options{StateDirectory: dirPerm}); err == nil {
			t.Fatalf("expected NewService to reject 0644 secret file fail-closed")
		}

		// 2. Symlink secret file rejected fail-closed.
		dirSym := t.TempDir()
		realTarget := filepath.Join(t.TempDir(), "real.json")
		if err := os.WriteFile(realTarget, raw, 0o600); err != nil {
			t.Fatalf("write target: %v", err)
		}
		if err := os.Symlink(realTarget, filepath.Join(dirSym, SecretFileName)); err != nil {
			t.Fatalf("symlink: %v", err)
		}
		if _, err := NewService(Options{StateDirectory: dirSym}); err == nil {
			t.Fatalf("expected NewService to reject symlinked secret file fail-closed")
		}
	}

	// 3. Invalid key format inside 0600 file rejected fail-closed.
	dirBadKey := t.TempDir()
	badRaw, _ := json.Marshal(Secret{Schema: SecretSchema, APIKey: "not-a-valid-key", RotatedAt: "2026-12-21T00:00:00Z"})
	if err := os.WriteFile(filepath.Join(dirBadKey, SecretFileName), badRaw, 0o600); err != nil {
		t.Fatalf("write bad key secret: %v", err)
	}
	if _, err := NewService(Options{StateDirectory: dirBadKey}); err == nil {
		t.Fatalf("expected NewService to reject malformed API key fail-closed")
	}
}

// TestP14QueuedRequestRechecksExposureAfterDequeue proves that hiding a model
// while a request is waiting in the concurrency queue causes that request to
// fail with 404 after dequeuing instead of calling the upstream backend.
func TestP14QueuedRequestRechecksExposureAfterDequeue(t *testing.T) {
	var upstreamHits atomic.Int32
	firstStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hit := upstreamHits.Add(1)
		if hit == 1 {
			firstStarted <- struct{}{}
			<-releaseFirst
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer upstream.Close()

	svc, baseURL, key := startGatewayForTest(t, Options{
		Catalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:             "m",
				Name:           "Model M",
				PiModel:        "localmodels-lib-m/m",
				State:          "loaded",
				BaseURL:        upstream.URL + "/v1",
				ServedModel:    "m",
				MaxConcurrency: 1,
				Installed:      true,
			}},
		},
		MaxWaiters:   2,
		QueueTimeout: 2 * time.Second,
	})

	send := func() int {
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST: %v", err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}

	done1 := make(chan int, 1)
	go func() { done1 <- send() }()
	<-firstStarted

	done2 := make(chan int, 1)
	go func() { done2 <- send() }()
	time.Sleep(40 * time.Millisecond)

	// Hide the model while request 2 is queued.
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{"m": false},
	}); err != nil {
		t.Fatalf("hide model: %v", err)
	}
	close(releaseFirst)

	if code1 := <-done1; code1 != http.StatusOK {
		t.Fatalf("request 1 expected 200, got %d", code1)
	}
	if code2 := <-done2; code2 != http.StatusNotFound {
		t.Fatalf("queued request 2 expected 404 after model hidden, got %d", code2)
	}
	if hits := upstreamHits.Load(); hits != 1 {
		t.Fatalf("expected hidden queued request never to hit upstream, got %d hits", hits)
	}
}

// TestP15P16MetricsSanitizationByteDirectionStatusesAndCountTokens verifies:
//   - Untrusted model IDs (including sk-lx-* or >128-byte strings) NEVER enter
//     metrics.Recent or networkactivity targets.
//   - Device-perspective byte direction: sent == responseBytes, received == requestBytes.
//   - HTTP 401 vs 403 recorded accurately (not collapsed into 403).
//   - GET /v1/models/{missing} records a 404 metric.
//   - /v1/messages/count_tokens does not inflate TotalRequests or PromptTokens.
func TestP15P16MetricsSanitizationByteDirectionStatusesAndCountTokens(t *testing.T) {
	largeReply := strings.Repeat("A", 2048)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"id":      "c-big",
			"object":  "chat.completion",
			"model":   "m",
			"choices": []map[string]any{{"index": 0, "message": map[string]any{"role": "assistant", "content": largeReply}, "finish_reason": "stop"}},
			"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 20, "total_tokens": 30},
		})
	}))
	defer upstream.Close()

	type actEvent struct {
		kind, target, boundary, state string
		sent, received                int64
	}
	var actMu sync.Mutex
	var acts []actEvent

	svc, baseURL, key := startGatewayForTest(t, Options{
		Catalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:             "m",
				Name:           "Model M",
				PiModel:        "localmodels-lib-m/m",
				State:          "loaded",
				BaseURL:        upstream.URL + "/v1",
				ServedModel:    "m",
				MaxConcurrency: 2,
				Installed:      true,
			}},
		},
		RecordActivity: func(kind, target, boundary, state string, sent, received int64) {
			actMu.Lock()
			acts = append(acts, actEvent{kind, target, boundary, state, sent, received})
			actMu.Unlock()
		},
	})

	// 1. Secret-like & oversized untrusted model strings.
	leakedSecretModel := "sk-lx-ACCIDENTALLY_PASTED_SECRET_KEY_1234567890"
	oversizedModel := strings.Repeat("z", 200)
	for _, badModel := range []string{leakedSecretModel, oversizedModel} {
		b, _ := json.Marshal(map[string]any{"model": badModel, "messages": []map[string]any{{"role": "user", "content": "hi"}}})
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/chat/completions", bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST bad model: %v", err)
		}
		_ = resp.Body.Close()
	}

	// 2. Unauthorized (401) vs Origin Forbidden (403).
	resp401, _ := http.Get(baseURL + "/v1/models")
	_ = resp401.Body.Close()
	if resp401.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", resp401.StatusCode)
	}
	req403, _ := http.NewRequest(http.MethodGet, baseURL+"/v1/models", nil)
	req403.Header.Set("Authorization", "Bearer "+key)
	req403.Header.Set("Origin", "https://evil.example")
	resp403, _ := http.DefaultClient.Do(req403)
	_ = resp403.Body.Close()
	if resp403.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", resp403.StatusCode)
	}

	// 3. GET /v1/models/{missing} records 404 without leaking secret-like path.
	req404, _ := http.NewRequest(http.MethodGet, baseURL+"/v1/models/"+leakedSecretModel, nil)
	req404.Header.Set("Authorization", "Bearer "+key)
	resp404, _ := http.DefaultClient.Do(req404)
	_ = resp404.Body.Close()
	if resp404.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 for missing model, got %d", resp404.StatusCode)
	}

	// 4. Successful small request -> large response: verify device byte direction.
	smallReq := `{"model":"m","messages":[{"role":"user","content":"hi"}]}`
	reqOK, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/chat/completions", strings.NewReader(smallReq))
	reqOK.Header.Set("Authorization", "Bearer "+key)
	respOK, err := http.DefaultClient.Do(reqOK)
	if err != nil {
		t.Fatalf("POST ok: %v", err)
	}
	okBytes, _ := io.ReadAll(respOK.Body)
	_ = respOK.Body.Close()
	if respOK.StatusCode != http.StatusOK {
		t.Fatalf("expected 200, got %d", respOK.StatusCode)
	}

	beforeCount := svc.Metrics()

	// 5. count_tokens must NOT inflate TotalRequests or PromptTokens.
	reqCT, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/messages/count_tokens", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"count these tokens please"}]}`))
	reqCT.Header.Set("x-api-key", key)
	respCT, err := http.DefaultClient.Do(reqCT)
	if err != nil {
		t.Fatalf("POST count_tokens: %v", err)
	}
	_ = respCT.Body.Close()
	if respCT.StatusCode != http.StatusOK {
		t.Fatalf("count_tokens expected 200, got %d", respCT.StatusCode)
	}

	afterCount := svc.Metrics()
	if afterCount.TotalRequests != beforeCount.TotalRequests || afterCount.PromptTokens != beforeCount.PromptTokens {
		t.Fatalf("count_tokens polluted inference counters: before=%+v after=%+v", beforeCount, afterCount)
	}

	// Verify NO untrusted model string leaked into Recent or networkactivity.
	var saw401, saw403, saw404 bool
	for _, r := range afterCount.Recent {
		if strings.Contains(r.ModelID, "sk-lx-") || len(r.ModelID) > maxModelIDBytes {
			t.Fatalf("untrusted model ID leaked into Recent: %+v", r)
		}
		if r.Status == http.StatusUnauthorized {
			saw401 = true
		}
		if r.Status == http.StatusForbidden {
			saw403 = true
		}
		if r.Protocol == "models" && r.Status == http.StatusNotFound {
			saw404 = true
		}
	}
	if !saw401 || !saw403 || !saw404 {
		t.Fatalf("expected distinct 401/403/404 metrics (saw401=%v saw403=%v saw404=%v): %+v", saw401, saw403, saw404, afterCount.Recent)
	}

	actMu.Lock()
	defer actMu.Unlock()
	var verifiedBytes bool
	for _, a := range acts {
		if strings.Contains(a.target, "sk-lx-") || len(a.target) > maxModelIDBytes {
			t.Fatalf("untrusted target leaked into networkactivity: %+v", a)
		}
		if a.kind == "chat" && a.target == "m" && a.state == "complete" {
			if a.sent < int64(len(okBytes)) || a.received != int64(len(smallReq)) || a.sent <= a.received {
				t.Fatalf("wrong device byte direction: expected sent>=%d (resp) and received==%d (req), got %+v", len(okBytes), len(smallReq), a)
			}
			verifiedBytes = true
		}
	}
	if !verifiedBytes {
		t.Fatalf("did not find completed chat networkactivity record in %+v", acts)
	}
}

// TestP17PostKeepaliveColdLoadAndVisionErrorsEmitSSEError verifies that once
// cold-load SSE keepalives have committed HTTP 200 headers, subsequent cold-load
// failures or vision mismatches emit protocol-canonical SSE error frames instead
// of ending with only keepalive comments.
func TestP17PostKeepaliveColdLoadAndVisionErrorsEmitSSEError(t *testing.T) {
	origInterval := sseKeepaliveInterval
	sseKeepaliveInterval = 15 * time.Millisecond
	t.Cleanup(func() { sseKeepaliveInterval = origInterval })

	cat := &fakeCatalog{
		loadDelay: 55 * time.Millisecond,
		loadErr:   errors.New("out of unified memory"),
		models: []ModelInfo{{
			ID:             "cold-fail",
			Name:           "Cold Fail",
			PiModel:        "localmodels-lib-cold/cold-fail",
			State:          "idle",
			BaseURL:        "http://127.0.0.1:9999/v1",
			ServedModel:    "cold-fail",
			MaxConcurrency: 2,
			Installed:      true,
		}},
	}
	_, baseURL, key := startGatewayForTest(t, Options{Catalog: cat})

	for _, tc := range []struct {
		name     string
		path     string
		body     string
		wantText []string
	}{
		{
			name:     "chat_cold_load_fail_after_keepalive",
			path:     "/v1/chat/completions",
			body:     `{"model":"cold-fail","stream":true,"messages":[{"role":"user","content":"hi"}]}`,
			wantText: []string{": keepalive", `"error"`, "out of unified memory"},
		},
		{
			name:     "responses_cold_load_fail_after_keepalive",
			path:     "/v1/responses",
			body:     `{"model":"cold-fail","stream":true,"input":"hi"}`,
			wantText: []string{": keepalive", "event: error", "out of unified memory"},
		},
		{
			name:     "anthropic_cold_load_fail_after_keepalive",
			path:     "/v1/messages",
			body:     `{"model":"cold-fail","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"hi"}]}`,
			wantText: []string{"event: ping", "event: error", "out of unified memory"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, baseURL+tc.path, strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer "+key)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("POST %s: %v", tc.path, err)
			}
			raw, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			text := string(raw)
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("expected committed SSE HTTP 200, got %d: %s", resp.StatusCode, text)
			}
			for _, w := range tc.wantText {
				if !strings.Contains(text, w) {
					t.Fatalf("SSE output missing %q:\n%s", w, text)
				}
			}
		})
	}
}

// TestP18ParallelToolCallsAndMultiSegmentSSEStateMachines validates interleaved
// parallel tool calls (with delayed tool names) and text->tool->text output
// ordering across Anthropic, Responses, and Chat SSE streams.
func TestP18ParallelToolCallsAndMultiSegmentSSEStateMachines(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		chunks := []map[string]any{
			{"id": "c-par", "object": "chat.completion.chunk", "model": "m", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": "Before tools. "}}}},
			// Interleaved tool_calls index 0 and index 1, with index 1 name arriving on a later chunk & index 0 lacking an ID.
			{"id": "c-par", "object": "chat.completion.chunk", "model": "m", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"tool_calls": []map[string]any{{"index": 0, "type": "function", "function": map[string]any{"name": "tool_a", "arguments": `{"x":`}}}}}}},
			{"id": "c-par", "object": "chat.completion.chunk", "model": "m", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"tool_calls": []map[string]any{{"index": 1, "id": "call_b", "type": "function", "function": map[string]any{"arguments": `{"y":`}}}}}}},
			{"id": "c-par", "object": "chat.completion.chunk", "model": "m", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"tool_calls": []map[string]any{{"index": 0, "function": map[string]any{"arguments": `1}`}}}}}}},
			{"id": "c-par", "object": "chat.completion.chunk", "model": "m", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"tool_calls": []map[string]any{{"index": 1, "function": map[string]any{"name": "tool_b", "arguments": `2}`}}}}}}},
			{"id": "c-par", "object": "chat.completion.chunk", "model": "m", "choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "After tools."}}}},
			{"id": "c-par", "object": "chat.completion.chunk", "model": "m", "choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": "tool_calls"}}},
		}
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

	_, baseURL, key := startGatewayForTest(t, Options{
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
	})

	// 1. Anthropic SSE: verify STRICT single-open-block state machine & both tools emitted cleanly.
	reqAnth, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/messages", strings.NewReader(`{"model":"m","max_tokens":256,"stream":true,"messages":[{"role":"user","content":"go"}]}`))
	reqAnth.Header.Set("x-api-key", key)
	respAnth, err := http.DefaultClient.Do(reqAnth)
	if err != nil {
		t.Fatalf("anthropic stream: %v", err)
	}
	anthRaw, _ := io.ReadAll(respAnth.Body)
	_ = respAnth.Body.Close()

	openBlocks := 0
	startedTools := map[string]bool{}
	for _, block := range strings.Split(string(anthRaw), "\n\n") {
		var evName, dataLine string
		for _, line := range strings.Split(block, "\n") {
			if strings.HasPrefix(line, "event: ") {
				evName = strings.TrimPrefix(line, "event: ")
			} else if strings.HasPrefix(line, "data: ") {
				dataLine = strings.TrimPrefix(line, "data: ")
			}
		}
		switch evName {
		case "content_block_start":
			if openBlocks != 0 {
				t.Fatalf("Anthropic violated single-open-block invariant (open=%d) in:\n%s", openBlocks, anthRaw)
			}
			openBlocks++
			var ev map[string]any
			_ = json.Unmarshal([]byte(dataLine), &ev)
			if cb, ok := ev["content_block"].(map[string]any); ok && cb["type"] == "tool_use" {
				name, _ := cb["name"].(string)
				if name == "" {
					t.Fatalf("Anthropic emitted tool_use content_block_start with empty name: %s", dataLine)
				}
				startedTools[name] = true
			}
		case "content_block_stop":
			if openBlocks != 1 {
				t.Fatalf("Anthropic emitted content_block_stop with open=%d in:\n%s", openBlocks, anthRaw)
			}
			openBlocks--
		}
	}
	if openBlocks != 0 {
		t.Fatalf("Anthropic ended with %d unclosed content blocks", openBlocks)
	}
	if !startedTools["tool_a"] || !startedTools["tool_b"] {
		t.Fatalf("expected both tool_a and tool_b emitted, got %+v\n%s", startedTools, anthRaw)
	}

	// 2. Responses SSE: verify distinct output_index items for text -> tool_a -> tool_b -> trailing text.
	reqResp, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/responses", strings.NewReader(`{"model":"m","stream":true,"input":"go"}`))
	reqResp.Header.Set("Authorization", "Bearer "+key)
	respResp, err := http.DefaultClient.Do(reqResp)
	if err != nil {
		t.Fatalf("responses stream: %v", err)
	}
	respRaw, _ := io.ReadAll(respResp.Body)
	_ = respResp.Body.Close()

	var completedPayload map[string]any
	for _, block := range strings.Split(string(respRaw), "\n\n") {
		if strings.Contains(block, "event: response.completed") {
			for _, line := range strings.Split(block, "\n") {
				if strings.HasPrefix(line, "data: ") {
					_ = json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &completedPayload)
				}
			}
		}
	}
	respObj, _ := completedPayload["response"].(map[string]any)
	outItems := asSlice(respObj["output"])
	if len(outItems) < 4 {
		t.Fatalf("expected 4 distinct output items (text, tool_a, tool_b, trailing text), got %d: %+v", len(outItems), outItems)
	}

	// 3. Chat SSE: verify synthesized tool_call ID for index 0 stays identical across chunks!
	reqChat, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/chat/completions", strings.NewReader(`{"model":"m","stream":true,"messages":[{"role":"user","content":"go"}]}`))
	reqChat.Header.Set("Authorization", "Bearer "+key)
	respChat, err := http.DefaultClient.Do(reqChat)
	if err != nil {
		t.Fatalf("chat stream: %v", err)
	}
	chatRaw, _ := io.ReadAll(respChat.Body)
	_ = respChat.Body.Close()
	idx0IDs := map[string]struct{}{}
	for _, line := range strings.Split(string(chatRaw), "\n") {
		if !strings.HasPrefix(line, "data: {") {
			continue
		}
		var ch map[string]any
		_ = json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ch)
		for _, c := range asSlice(ch["choices"]) {
			cm, _ := c.(map[string]any)
			delta, _ := cm["delta"].(map[string]any)
			for _, tc := range asSlice(delta["tool_calls"]) {
				tcm, _ := tc.(map[string]any)
				idx, _ := jsonNumberInt(tcm["index"])
				if idx == 0 {
					if id, _ := tcm["id"].(string); id != "" {
						idx0IDs[id] = struct{}{}
					}
				}
			}
		}
	}
	if len(idx0IDs) != 1 {
		t.Fatalf("expected exactly 1 stable synthesized tool call ID for index 0, got %+v", idx0IDs)
	}
}

// TestP19IdleTimeoutOversizedUpstreamAndOversizedSSE validates upstream idle
// timeouts releasing model leases, non-stream maxBytes+1 overflow rejection,
// and oversized SSE line rejection.
func TestP19IdleTimeoutOversizedUpstreamAndOversizedSSE(t *testing.T) {
	// 1. Unit check: readBoundedUpstreamBody rejects payload > maxBytes instead of truncating.
	_, err := readBoundedUpstreamBody(strings.NewReader("0123456789X"), 10)
	if !errors.Is(err, errUpstreamPayloadTooLarge) {
		t.Fatalf("expected errUpstreamPayloadTooLarge, got %v", err)
	}
	okData, err := readBoundedUpstreamBody(strings.NewReader("0123456789"), 10)
	if err != nil || string(okData) != "0123456789" {
		t.Fatalf("expected exact-limit read to succeed, got %q err=%v", okData, err)
	}

	// 2. Stalled silent upstream triggers UpstreamIdleTimeout and releases lease cleanly.
	upstreamCancelled := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"start"}}]}`+"\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		<-r.Context().Done()
		select {
		case upstreamCancelled <- struct{}{}:
		default:
		}
	}))
	defer upstream.Close()

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "m",
			Name:           "Model M",
			PiModel:        "localmodels-lib-m/m",
			State:          "loaded",
			BaseURL:        upstream.URL + "/v1",
			ServedModel:    "m",
			MaxConcurrency: 1,
			Installed:      true,
		}},
	}
	_, baseURL, key := startGatewayForTest(t, Options{
		Catalog:             cat,
		UpstreamIdleTimeout: 80 * time.Millisecond,
	})

	req, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/chat/completions", strings.NewReader(`{"model":"m","stream":true,"messages":[{"role":"user","content":"stall"}]}`))
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST stalled stream: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	select {
	case <-upstreamCancelled:
	case <-time.After(2 * time.Second):
		t.Fatalf("expected stalled upstream to be canceled by UpstreamIdleTimeout")
	}
	if strings.Contains(string(body), "data: [DONE]") {
		t.Fatalf("stalled stream must not emit [DONE]: %s", body)
	}
	if active := cat.activeLeases.Load(); active != 0 {
		t.Fatalf("expected 0 active leases after idle timeout, got %d", active)
	}
}

// TestP110StrictMultimodalWhitelistAcrossAllProtocols ensures Chat, Responses,
// and Anthropic enforce identical media whitelists: rejecting image/svg+xml,
// corrupt base64, unsupported audio/file/document blocks, and nested tool images.
func TestP110StrictMultimodalWhitelistAcrossAllProtocols(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c-mm","object":"chat.completion","model":"vl","choices":[{"index":0,"message":{"role":"assistant","content":"vision ok"},"finish_reason":"stop"}]}`)
	}))
	defer upstream.Close()

	_, baseURL, key := startGatewayForTest(t, Options{
		Catalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:             "vl",
				Name:           "Vision Model",
				PiModel:        "localmodels-lib-vl/vl",
				State:          "loaded",
				BaseURL:        upstream.URL + "/v1",
				ServedModel:    "vl",
				Vision:         true,
				MaxConcurrency: 2,
				Installed:      true,
			}},
		},
	})

	post := func(path string, body map[string]any) int {
		b, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, baseURL+path, bytes.NewReader(b))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		_ = resp.Body.Close()
		return resp.StatusCode
	}

	validPNG := "iVBORw0KGgo="

	badCases := []struct {
		name string
		path string
		body map[string]any
	}{
		{
			name: "chat_svg_image",
			path: "/v1/chat/completions",
			body: map[string]any{"model": "vl", "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "image_url", "image_url": map[string]any{"url": "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}}}}}},
		},
		{
			name: "chat_invalid_base64",
			path: "/v1/chat/completions",
			body: map[string]any{"model": "vl", "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,%%%invalid%%%"}}}}}},
		},
		{
			name: "chat_input_audio_block",
			path: "/v1/chat/completions",
			body: map[string]any{"model": "vl", "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "input_audio", "input_audio": map[string]any{"data": "AAAA", "format": "wav"}}}}}},
		},
		{
			name: "chat_nested_tool_image",
			path: "/v1/chat/completions",
			body: map[string]any{"model": "vl", "messages": []map[string]any{{"role": "tool", "tool_call_id": "call_1", "content": []map[string]any{{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64," + validPNG}}}}}},
		},
		{
			name: "responses_input_file",
			path: "/v1/responses",
			body: map[string]any{"model": "vl", "input": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "input_file", "filename": "a.pdf"}}}}},
		},
		{
			name: "responses_svg_image",
			path: "/v1/responses",
			body: map[string]any{"model": "vl", "input": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "input_image", "image_url": "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="}}}}},
		},
		{
			name: "responses_tool_output_image",
			path: "/v1/responses",
			body: map[string]any{"model": "vl", "input": []map[string]any{{"type": "function_call_output", "call_id": "c1", "output": []map[string]any{{"type": "input_image", "image_url": "data:image/png;base64," + validPNG}}}}},
		},
		{
			name: "anthropic_document_block",
			path: "/v1/messages",
			body: map[string]any{"model": "vl", "max_tokens": 64, "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "document", "source": map[string]any{"type": "base64", "media_type": "application/pdf", "data": "JVBERi0="}}}}}},
		},
		{
			name: "anthropic_svg_image",
			path: "/v1/messages",
			body: map[string]any{"model": "vl", "max_tokens": 64, "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/svg+xml", "data": "PHN2Zz48L3N2Zz4="}}}}}},
		},
		{
			name: "anthropic_tool_result_image",
			path: "/v1/messages",
			body: map[string]any{"model": "vl", "max_tokens": 64, "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "tool_result", "tool_use_id": "t1", "content": []map[string]any{{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": validPNG}}}}}}}},
		},
	}

	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if code := post(tc.path, tc.body); code != http.StatusBadRequest {
				t.Fatalf("%s expected 400, got %d", tc.name, code)
			}
		})
	}

	// Valid PNG base64 succeeds on all 3 protocols.
	for _, tc := range []struct {
		name string
		path string
		body map[string]any
	}{
		{
			"chat_valid_png",
			"/v1/chat/completions",
			map[string]any{"model": "vl", "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64," + validPNG}}}}}},
		},
		{
			"responses_valid_png",
			"/v1/responses",
			map[string]any{"model": "vl", "input": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "input_image", "image_url": "data:image/png;base64," + validPNG}}}}},
		},
		{
			"anthropic_valid_png",
			"/v1/messages",
			map[string]any{"model": "vl", "max_tokens": 64, "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": validPNG}}}}}},
		},
	} {
		if code := post(tc.path, tc.body); code != http.StatusOK {
			t.Fatalf("%s expected 200, got %d", tc.name, code)
		}
	}
}

// TestP21P22MultiOriginHostStrictnessAndControlJSONValidation validates:
//   - Multiple Origin headers where first is empty and second is non-empty -> 403.
//   - Non-bound RFC1918 Host header rejected 403 even when LAN sharing is enabled.
//   - Control API rejects trailing JSON tokens and missing required airgap enabled field.
func TestP21P22MultiOriginHostStrictnessAndControlJSONValidation(t *testing.T) {
	listenFn, _ := mockLANListen("192.168.1.50")
	svc, baseURL, key := startGatewayForTest(t, Options{
		DiscoverLANIPs: func() []string { return []string{"192.168.1.50"} },
		Listen:         listenFn,
	})
	lanOn := true
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &lanOn}); err != nil {
		t.Fatalf("enable LAN: %v", err)
	}

	// Multi-header Origin: empty first + evil second -> 403.
	reqOrig, _ := http.NewRequest(http.MethodGet, baseURL+"/v1/models", nil)
	reqOrig.Header.Set("Authorization", "Bearer "+key)
	reqOrig.Header.Add("Origin", "")
	reqOrig.Header.Add("Origin", "https://evil.example")
	respOrig, err := http.DefaultClient.Do(reqOrig)
	if err != nil {
		t.Fatalf("multi-origin request: %v", err)
	}
	_ = respOrig.Body.Close()
	if respOrig.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for multi-header Origin, got %d", respOrig.StatusCode)
	}

	// Non-bound RFC1918 Host -> 403 (only bound LAN IPs / loopback / hostname allowed).
	reqHost, _ := http.NewRequest(http.MethodGet, baseURL+"/v1/models", nil)
	reqHost.Host = "10.99.88.77:23333"
	reqHost.Header.Set("Authorization", "Bearer "+key)
	respHost, err := http.DefaultClient.Do(reqHost)
	if err != nil {
		t.Fatalf("non-bound host request: %v", err)
	}
	_ = respHost.Body.Close()
	if respHost.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-bound RFC1918 Host, got %d", respHost.StatusCode)
	}

	// Control API strict JSON validation.
	ctrl := httptest.NewServer(svc.ControlHTTPHandler())
	defer ctrl.Close()

	reqTrailing, _ := http.NewRequest(http.MethodPut, ctrl.URL+"/v1/unified-gateway/config", strings.NewReader(`{"auto_load_idle":true}{"extra":1}`))
	respTrailing, err := http.DefaultClient.Do(reqTrailing)
	if err != nil {
		t.Fatalf("trailing JSON request: %v", err)
	}
	_ = respTrailing.Body.Close()
	if respTrailing.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for trailing JSON bytes, got %d", respTrailing.StatusCode)
	}

	respMissingEnabled, err := http.Post(ctrl.URL+"/v1/unified-gateway/airgap-sync", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("missing enabled request: %v", err)
	}
	_ = respMissingEnabled.Body.Close()
	if respMissingEnabled.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing enabled field on airgap-sync, got %d", respMissingEnabled.StatusCode)
	}
}
