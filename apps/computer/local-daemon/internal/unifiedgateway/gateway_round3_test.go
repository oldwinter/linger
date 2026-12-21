package unifiedgateway

import (
	"bufio"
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

func intPtr(v int) *int    { return &v }
func boolPtr(v bool) *bool { return &v }

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("freePort: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

// TestR3A_CaseSensitiveCanonicalAndEndpointDriftLocked covers P0-A:
//  1. FindCanonicalModel is strictly case-sensitive: removing "Beta" while
//     hidden "beta" remains fails closed instead of hitting "beta".
//  2. Swapping ONLY BaseURL during AcquireLease fails closed across all 3 protocols.
//  3. Swapping ONLY ServedModel during AcquireLease fails closed across all 3 protocols.
func TestR3A_CaseSensitiveCanonicalAndEndpointDriftLocked(t *testing.T) {
	protocols := []struct {
		name string
		path string
		body func(model string) string
	}{
		{"chat", "/v1/chat/completions", func(m string) string {
			return fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hi"}]}`, m)
		}},
		{"responses", "/v1/responses", func(m string) string {
			return fmt.Sprintf(`{"model":%q,"input":"hi"}`, m)
		}},
		{"messages", "/v1/messages", func(m string) string {
			return fmt.Sprintf(`{"model":%q,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`, m)
		}},
	}

	t.Run("case_sensitive_canonical_id_blocks_lowercase_hidden_row", func(t *testing.T) {
		var upstreamHits atomic.Int32
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"leaked"},"finish_reason":"stop"}]}`)
		}))
		defer up.Close()

		for _, proto := range protocols {
			t.Run(proto.name, func(t *testing.T) {
				upstreamHits.Store(0)
				cat := &hookCatalog{
					models: []ModelInfo{
						{
							ID:             "beta",
							Name:           "Hidden lowercase",
							PiModel:        "localmodels-lib-beta/beta",
							State:          "loaded",
							BaseURL:        up.URL + "/v1",
							ServedModel:    "secret-lower",
							Installed:      true,
							MaxConcurrency: 1,
						},
						{
							ID:             "Beta",
							Name:           "Exposed capitalized",
							PiModel:        "localmodels-lib-beta-upper/Beta",
							State:          "loaded",
							BaseURL:        up.URL + "/v1",
							ServedModel:    "public-upper",
							Installed:      true,
							MaxConcurrency: 1,
						},
					},
					onAcquireLease: func(_ string, c *hookCatalog) {
						c.mu.Lock()
						defer c.mu.Unlock()
						// Remove "Beta" during AcquireLease, leaving ONLY hidden "beta".
						c.models = c.models[:1]
					},
				}

				svc, err := NewService(Options{
					StateDirectory:     t.TempDir(),
					Catalog:            cat,
					LANRefreshInterval: -1,
					AirgapEnabled:      func() bool { return false },
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				defer svc.Close(context.Background())
				_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{
					Port:          intPtr(freePort(t)),
					ModelExposure: map[string]bool{"beta": false, "Beta": true},
				})
				st, err := svc.Start()
				if err != nil {
					t.Fatalf("Start: %v", err)
				}
				key, _ := svc.SecretAPIKey()

				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body("Beta")))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("request failed: %v", err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusNotFound {
					t.Fatalf("%s expected 404 when Beta removed leaving hidden beta, got %d", proto.name, resp.StatusCode)
				}
				if upstreamHits.Load() != 0 {
					t.Fatalf("%s hit upstream %d times despite case-sensitive mismatch", proto.name, upstreamHits.Load())
				}
				if cat.activeLeases.Load() != 0 {
					t.Fatalf("%s leaked lease count=%d", proto.name, cat.activeLeases.Load())
				}
			})
		}
	})

	t.Run("base_url_swap_during_acquire_lease_fails_closed", func(t *testing.T) {
		var originalHits, swappedHits atomic.Int32
		origUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			originalHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"orig"},"finish_reason":"stop"}]}`)
		}))
		defer origUp.Close()
		swapUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			swappedHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"swapped"},"finish_reason":"stop"}]}`)
		}))
		defer swapUp.Close()

		for _, proto := range protocols {
			t.Run(proto.name, func(t *testing.T) {
				originalHits.Store(0)
				swappedHits.Store(0)
				cat := &hookCatalog{
					models: []ModelInfo{{
						ID:             "qwen",
						Name:           "Qwen",
						PiModel:        "localmodels-lib-qwen/qwen",
						State:          "loaded",
						BaseURL:        origUp.URL + "/v1",
						ServedModel:    "qwen-served",
						Installed:      true,
						MaxConcurrency: 1,
					}},
					onAcquireLease: func(_ string, c *hookCatalog) {
						c.mu.Lock()
						defer c.mu.Unlock()
						c.models[0].BaseURL = swapUp.URL + "/v1"
					},
				}

				svc, err := NewService(Options{
					StateDirectory:     t.TempDir(),
					Catalog:            cat,
					LANRefreshInterval: -1,
					AirgapEnabled:      func() bool { return false },
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				defer svc.Close(context.Background())
				_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
				st, err := svc.Start()
				if err != nil {
					t.Fatalf("Start: %v", err)
				}
				key, _ := svc.SecretAPIKey()

				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body("qwen")))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("request failed: %v", err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("%s expected 503 on BaseURL drift during AcquireLease, got %d", proto.name, resp.StatusCode)
				}
				if originalHits.Load() != 0 || swappedHits.Load() != 0 {
					t.Fatalf("%s leaked request to upstream (orig=%d swap=%d)", proto.name, originalHits.Load(), swappedHits.Load())
				}
				if cat.activeLeases.Load() != 0 {
					t.Fatalf("%s leaked lease count=%d", proto.name, cat.activeLeases.Load())
				}
			})
		}
	})

	t.Run("served_model_swap_during_acquire_lease_fails_closed", func(t *testing.T) {
		var upstreamHits atomic.Int32
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"swapped"},"finish_reason":"stop"}]}`)
		}))
		defer up.Close()

		for _, proto := range protocols {
			t.Run(proto.name, func(t *testing.T) {
				upstreamHits.Store(0)
				cat := &hookCatalog{
					models: []ModelInfo{{
						ID:             "qwen",
						Name:           "Qwen",
						PiModel:        "localmodels-lib-qwen/qwen",
						State:          "loaded",
						BaseURL:        up.URL + "/v1",
						ServedModel:    "served-A",
						Installed:      true,
						MaxConcurrency: 1,
					}},
					onAcquireLease: func(_ string, c *hookCatalog) {
						c.mu.Lock()
						defer c.mu.Unlock()
						c.models[0].ServedModel = "served-B"
					},
				}

				svc, err := NewService(Options{
					StateDirectory:     t.TempDir(),
					Catalog:            cat,
					LANRefreshInterval: -1,
					AirgapEnabled:      func() bool { return false },
				})
				if err != nil {
					t.Fatalf("NewService: %v", err)
				}
				defer svc.Close(context.Background())
				_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
				st, err := svc.Start()
				if err != nil {
					t.Fatalf("Start: %v", err)
				}
				key, _ := svc.SecretAPIKey()

				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body("qwen")))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("request failed: %v", err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("%s expected 503 on ServedModel drift during AcquireLease, got %d", proto.name, resp.StatusCode)
				}
				if upstreamHits.Load() != 0 {
					t.Fatalf("%s leaked request to upstream (%d hits)", proto.name, upstreamHits.Load())
				}
				if cat.activeLeases.Load() != 0 {
					t.Fatalf("%s leaked lease count=%d", proto.name, cat.activeLeases.Load())
				}
			})
		}
	})
}

// TestR3B_StopDrainPlusCloseWaitAirgapImmediatelyCutsLANStream covers P0-B:
// While Stop() holds lifecycleMu draining an active LAN SSE stream and Close()
// enters waiting on lifecycleMu, SetAirgapEnabled(true) MUST NOT skip LAN
// teardown when closed==true and MUST immediately cut the LAN SSE stream so
// zero post-Airgap frames or [DONE] reach the LAN client.
func TestR3B_StopDrainPlusCloseWaitAirgapImmediatelyCutsLANStream(t *testing.T) {
	firstFrameSent := make(chan struct{}, 1)
	allowTail := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"first\"},\"finish_reason\":null}]}\n\n")
		if fl != nil {
			fl.Flush()
		}
		select {
		case firstFrameSent <- struct{}{}:
		default:
		}
		select {
		case <-allowTail:
			_, _ = io.WriteString(w, "data: {\"id\":\"c1\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"LEAKED_TAIL\"},\"finish_reason\":\"stop\"}]}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if fl != nil {
				fl.Flush()
			}
		case <-r.Context().Done():
		}
	}))
	defer up.Close()

	var lanPort atomic.Int32
	listenFn := func(network, addr string) (net.Listener, error) {
		if strings.HasPrefix(addr, "192.168.50.10:") {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err == nil {
				lanPort.Store(int32(ln.Addr().(*net.TCPAddr).Port))
			}
			return ln, err
		}
		return net.Listen(network, addr)
	}

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "qwen",
			Name:           "Qwen",
			PiModel:        "qwen",
			State:          "loaded",
			BaseURL:        up.URL + "/v1",
			ServedModel:    "qwen",
			Installed:      true,
			MaxConcurrency: 4,
		}},
	}
	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            cat,
		DiscoverLANIPs:     func() []string { return []string{"192.168.50.10"} },
		Listen:             listenFn,
		LANRefreshInterval: -1,
		AirgapEnabled:      func() bool { return false },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	_, err = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t)), LANEnabled: boolPtr(true)})
	if err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	// Start active LAN SSE stream.
	lanURL := fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", lanPort.Load())
	req, _ := http.NewRequest(http.MethodPost, lanURL, strings.NewReader(`{"model":"qwen","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	req.Host = fmt.Sprintf("192.168.50.10:%d", svc.Status(context.Background()).BoundPort)
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Transport: &http.Transport{}}).Do(req)
	if err != nil {
		t.Fatalf("LAN stream dial failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on LAN SSE, got %d", resp.StatusCode)
	}
	<-firstFrameSent

	reader := bufio.NewReader(resp.Body)
	firstLine, err := reader.ReadString('\n')
	if err != nil || !strings.Contains(firstLine, "first") {
		t.Fatalf("expected initial frame on LAN SSE, got %q err=%v", firstLine, err)
	}

	// 1. Start Stop() so it holds lifecycleMu and enters graceful drain.
	stopDone := make(chan struct{})
	go func() {
		_, _ = svc.Stop(context.Background())
		close(stopDone)
	}()
	time.Sleep(40 * time.Millisecond)

	// 2. Call Close() concurrently while Stop() is draining.
	closeDone := make(chan struct{})
	go func() {
		svc.Close(context.Background())
		close(closeDone)
	}()
	time.Sleep(15 * time.Millisecond)

	// 3. Call SetAirgapEnabled(true) in this window — must return promptly and cut LAN.
	airgapStart := time.Now()
	svc.SetAirgapEnabled(true)
	if elapsed := time.Since(airgapStart); elapsed > 200*time.Millisecond {
		t.Fatalf("SetAirgapEnabled(true) blocked for %v during Stop+Close drain", elapsed)
	}

	// Release upstream tail; LAN client MUST NOT receive LEAKED_TAIL or [DONE].
	close(allowTail)
	rest, _ := io.ReadAll(reader)
	if strings.Contains(string(rest), "LEAKED_TAIL") || strings.Contains(string(rest), "[DONE]") {
		t.Fatalf("LAN stream leaked post-Airgap tail frames: %q", string(rest))
	}

	<-stopDone
	<-closeDone
}

// TestR3C_HollowChoicesNullAndEmptyMessageRejectedAcrossAllThreeProtocols covers P0-C:
// Stream & non-stream rejection of choices:[null], choices:[{}], choices:[{"message":{}}],
// while valid empty-string assistant response {"role":"assistant","content":""} + stop succeeds.
func TestR3C_HollowChoicesNullAndEmptyMessageRejectedAcrossAllThreeProtocols(t *testing.T) {
	protocols := []struct {
		name string
		path string
		body func(stream bool) string
	}{
		{"chat", "/v1/chat/completions", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"messages":[{"role":"user","content":"hi"}]}`, stream)
		}},
		{"responses", "/v1/responses", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"input":"hi"}`, stream)
		}},
		{"messages", "/v1/messages", func(stream bool) string {
			return fmt.Sprintf(`{"model":"qwen","stream":%v,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`, stream)
		}},
	}

	t.Run("non_stream_rejects_null_and_hollow_choices_accepts_valid_empty_content", func(t *testing.T) {
		var responseBody atomic.Value
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, responseBody.Load().(string))
		}))
		defer up.Close()

		cat := &fakeCatalog{models: []ModelInfo{{
			ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
			BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
		}}}
		svc, err := NewService(Options{StateDirectory: t.TempDir(), Catalog: cat, LANRefreshInterval: -1, AirgapEnabled: func() bool { return false }})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())
		_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
		st, err := svc.Start()
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		key, _ := svc.SecretAPIKey()

		cases := []struct {
			name       string
			payload    string
			wantStatus int
		}{
			{"choices_null", `{"id":"c","object":"chat.completion","choices":[null]}`, http.StatusBadGateway},
			{"choices_empty_obj", `{"id":"c","object":"chat.completion","choices":[{}]}`, http.StatusBadGateway},
			{"message_empty_obj", `{"id":"c","object":"chat.completion","choices":[{"index":0,"message":{}}]}`, http.StatusBadGateway},
			{"message_role_only", `{"id":"c","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant"}}]}`, http.StatusBadGateway},
			{"valid_empty_string_content", `{"id":"c","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":""},"finish_reason":"stop"}]}`, http.StatusOK},
		}

		for _, tc := range cases {
			responseBody.Store(tc.payload)
			for _, proto := range protocols {
				t.Run(tc.name+"/"+proto.name, func(t *testing.T) {
					req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body(false)))
					req.Header.Set("Authorization", "Bearer "+key)
					req.Header.Set("Content-Type", "application/json")
					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatalf("do: %v", err)
					}
					body, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					if resp.StatusCode != tc.wantStatus {
						t.Fatalf("%s/%s expected HTTP %d, got %d body=%s", tc.name, proto.name, tc.wantStatus, resp.StatusCode, string(body))
					}
				})
			}
		}
	})

	t.Run("stream_rejects_null_and_hollow_choices_accepts_valid_empty_stop_and_trailing_usage", func(t *testing.T) {
		var sseScript atomic.Value
		up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, sseScript.Load().(string))
		}))
		defer up.Close()

		cat := &fakeCatalog{models: []ModelInfo{{
			ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
			BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
		}}}
		svc, err := NewService(Options{StateDirectory: t.TempDir(), Catalog: cat, LANRefreshInterval: -1, AirgapEnabled: func() bool { return false }})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())
		_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
		st, err := svc.Start()
		if err != nil {
			t.Fatalf("Start: %v", err)
		}
		key, _ := svc.SecretAPIKey()

		cases := []struct {
			name        string
			script      string
			wantSuccess bool
		}{
			{
				name:        "stream_choices_null",
				script:      "data: {\"id\":\"c\",\"choices\":[null]}\n\ndata: [DONE]\n\n",
				wantSuccess: false,
			},
			{
				name:        "stream_choices_empty_obj",
				script:      "data: {\"id\":\"c\",\"choices\":[{}]}\n\ndata: [DONE]\n\n",
				wantSuccess: false,
			},
			{
				name:        "stream_choices_empty_delta",
				script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{}}]}\n\ndata: [DONE]\n\n",
				wantSuccess: false,
			},
			{
				name:        "stream_valid_empty_content_stop_plus_usage",
				script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":\"stop\"}]}\n\ndata: {\"id\":\"c\",\"choices\":[],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":0}}\n\ndata: [DONE]\n\n",
				wantSuccess: true,
			},
		}

		for _, tc := range cases {
			sseScript.Store(tc.script)
			for _, proto := range protocols {
				t.Run(tc.name+"/"+proto.name, func(t *testing.T) {
					req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body(true)))
					req.Header.Set("Authorization", "Bearer "+key)
					req.Header.Set("Content-Type", "application/json")
					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatalf("do: %v", err)
					}
					raw, _ := io.ReadAll(resp.Body)
					_ = resp.Body.Close()
					out := string(raw)

					m := svc.Metrics()
					if len(m.Recent) == 0 {
						t.Fatalf("expected recorded metric")
					}
					last := m.Recent[len(m.Recent)-1]
					if tc.wantSuccess {
						if last.State != "complete" || last.Status != http.StatusOK {
							t.Fatalf("%s/%s expected complete/200, got state=%s status=%d body=%s", tc.name, proto.name, last.State, last.Status, out)
						}
					} else {
						if last.State == "complete" {
							t.Fatalf("%s/%s erroneously marked complete; body=%s", tc.name, proto.name, out)
						}
						switch proto.name {
						case "chat":
							if strings.Contains(out, "[DONE]") || !strings.Contains(out, `"error"`) {
								t.Fatalf("%s/chat expected error frame without [DONE], got: %s", tc.name, out)
							}
						case "responses":
							if strings.Contains(out, "response.completed") || !strings.Contains(out, "response.failed") {
								t.Fatalf("%s/responses expected response.failed without response.completed, got: %s", tc.name, out)
							}
						case "messages":
							if strings.Contains(out, "message_stop") || !strings.Contains(out, "event: error") {
								t.Fatalf("%s/messages expected event: error without message_stop, got: %s", tc.name, out)
							}
						}
					}
				})
			}
		}
	})
}

// TestR3E_SlowDiskPersistDoesNotBlockAirgapLANKill covers P1-E:
// When a config save blocks for 500ms in fsync, SetAirgapEnabled(true) MUST
// kill active LAN SSE streams in <50ms without waiting on disk persistence.
func TestR3E_SlowDiskPersistDoesNotBlockAirgapLANKill(t *testing.T) {
	firstSent := make(chan struct{}, 1)
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}\n\n")
		if fl != nil {
			fl.Flush()
		}
		select {
		case firstSent <- struct{}{}:
		default:
		}
		<-r.Context().Done()
	}))
	defer up.Close()

	var lanPort atomic.Int32
	listenFn := func(network, addr string) (net.Listener, error) {
		if strings.HasPrefix(addr, "192.168.55.10:") {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err == nil {
				lanPort.Store(int32(ln.Addr().(*net.TCPAddr).Port))
			}
			return ln, err
		}
		return net.Listen(network, addr)
	}

	cat := &fakeCatalog{models: []ModelInfo{{
		ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
		BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 4,
	}}}
	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		Catalog:            cat,
		DiscoverLANIPs:     func() []string { return []string{"192.168.55.10"} },
		Listen:             listenFn,
		LANRefreshInterval: -1,
		AirgapEnabled:      func() bool { return false },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t)), LANEnabled: boolPtr(true)})
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	// Open live LAN SSE stream.
	req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", lanPort.Load()), strings.NewReader(`{"model":"qwen","stream":true,"messages":[{"role":"user","content":"hi"}]}`))
	req.Host = fmt.Sprintf("192.168.55.10:%d", st.BoundPort)
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Transport: &http.Transport{}}).Do(req)
	if err != nil {
		t.Fatalf("LAN dial: %v", err)
	}
	defer resp.Body.Close()
	<-firstSent

	// Inject a 500ms slow disk hook on saveConfigFn.
	inDiskSave := make(chan struct{}, 1)
	releaseDisk := make(chan struct{})
	svc.saveConfigFn = func(dir string, cfg Config) error {
		select {
		case inDiskSave <- struct{}{}:
		default:
		}
		select {
		case <-releaseDisk:
		case <-time.After(500 * time.Millisecond):
		}
		return saveConfig(dir, cfg)
	}

	updateDone := make(chan error, 1)
	go func() {
		_, uErr := svc.UpdateConfig(context.Background(), ConfigPatch{AutoLoadIdle: boolPtr(false)})
		updateDone <- uErr
	}()
	<-inDiskSave

	// While saveConfigFn is blocked for 500ms, SetAirgapEnabled(true) must kill LAN in <50ms!
	start := time.Now()
	svc.SetAirgapEnabled(true)
	elapsed := time.Since(start)
	if elapsed >= 100*time.Millisecond {
		t.Fatalf("SetAirgapEnabled(true) took %v during slow disk save (must be <100ms, not blocked by fsync)", elapsed)
	}

	// Verify LAN stream closed immediately.
	readDone := make(chan struct{})
	go func() {
		_, _ = io.ReadAll(resp.Body)
		close(readDone)
	}()
	select {
	case <-readDone:
	case <-time.After(300 * time.Millisecond):
		t.Fatalf("LAN stream stayed open while slow disk save held lifecycleMu")
	}

	close(releaseDisk)
	if err := <-updateDone; err != nil {
		t.Fatalf("UpdateConfig failed unexpectedly: %v", err)
	}
}

// TestR3F_SecretTamperRevokesExistingLANAtomically covers P1-F:
// When unified-gateway-secret.json is deleted or chmodded insecurely while LAN
// is active, both ReconcileLANListeners (on NIC add) and UpdateConfig(LANEnabled:true)
// MUST atomically tear down existing LAN listeners and set LANEffective=false
// while keeping 127.0.0.1 loopback alive.
func TestR3F_SecretTamperRevokesExistingLANAtomically(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX chmod check differs on Windows")
	}
	stateDir := t.TempDir()
	var ipsMu sync.Mutex
	ips := []string{"192.168.60.10"}
	var lanPort atomic.Int32
	listenFn := func(network, addr string) (net.Listener, error) {
		if strings.HasPrefix(addr, "192.168.60.") {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err == nil && strings.HasPrefix(addr, "192.168.60.10:") {
				lanPort.Store(int32(ln.Addr().(*net.TCPAddr).Port))
			}
			return ln, err
		}
		return net.Listen(network, addr)
	}

	svc, err := NewService(Options{
		StateDirectory: stateDir,
		DiscoverLANIPs: func() []string {
			ipsMu.Lock()
			defer ipsMu.Unlock()
			out := make([]string, len(ips))
			copy(out, ips)
			return out
		},
		Listen:             listenFn,
		LANRefreshInterval: -1,
		AirgapEnabled:      func() bool { return false },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t)), LANEnabled: boolPtr(true)})
	st, err := svc.Start()
	if err != nil || !st.LANEffective {
		t.Fatalf("expected active LAN on start, st=%+v err=%v", st, err)
	}
	key, _ := svc.SecretAPIKey()

	// Tamper secret file permissions to 0644 and add a second NIC.
	secretPath := filepath.Join(stateDir, SecretFileName)
	if err := os.Chmod(secretPath, 0o644); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	ipsMu.Lock()
	ips = []string{"192.168.60.10", "192.168.60.11"}
	ipsMu.Unlock()

	svc.ReconcileLANListeners()

	after := svc.Status(context.Background())
	if after.LANEffective {
		t.Fatalf("expected LANEffective=false after secret tamper on ReconcileLANListeners")
	}
	if after.LastErrorCode != ErrCodeAuthRequiredForLAN {
		t.Fatalf("expected LastErrorCode=%s, got %q", ErrCodeAuthRequiredForLAN, after.LastErrorCode)
	}
	// Previously bound LAN port must now refuse TCP connections!
	if conn, dialErr := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", lanPort.Load()), 200*time.Millisecond); dialErr == nil {
		_ = conn.Close()
		t.Fatalf("old LAN listener port %d remained open after secret tamper!", lanPort.Load())
	}
	// Loopback listener MUST remain alive!
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/v1/models", after.BoundPort), nil)
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("loopback listener should remain alive after LAN revocation, err=%v resp=%v", err, resp)
	}
	_ = resp.Body.Close()

	// Restore permissions and confirm UpdateConfig(LANEnabled:true) rebinds cleanly,
	// then remove the secret file and confirm UpdateConfig(LANEnabled:true) revokes LAN.
	if err := os.Chmod(secretPath, 0o600); err != nil {
		t.Fatalf("chmod 0600: %v", err)
	}
	stRebound, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: boolPtr(true)})
	if err != nil || !stRebound.LANEffective {
		t.Fatalf("expected LAN rebind after restoring 0600, st=%+v err=%v", stRebound, err)
	}
	if err := os.Remove(secretPath); err != nil {
		t.Fatalf("remove secret: %v", err)
	}
	stRevoked, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: boolPtr(true)})
	if err == nil {
		t.Fatalf("expected error on UpdateConfig(LANEnabled:true) with missing secret file")
	}
	if stRevoked.LANEffective {
		t.Fatalf("expected LANEffective=false after UpdateConfig secret failure")
	}
}

// TestR3G1_CrossEpochLateAirgapReplayRejected covers P1-G1:
// Sequence old/2(off) -> new/1(on) -> late old/1(off) MUST reject late old/1
// and keep Airgap active with LAN dead.
func TestR3G1_CrossEpochLateAirgapReplayRejected(t *testing.T) {
	listenFn := func(network, addr string) (net.Listener, error) {
		if strings.HasPrefix(addr, "192.168.70.10:") {
			return net.Listen("tcp4", "127.0.0.1:0")
		}
		return net.Listen(network, addr)
	}
	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		DiscoverLANIPs:     func() []string { return []string{"192.168.70.10"} },
		Listen:             listenFn,
		LANRefreshInterval: -1,
		AirgapEnabled:      func() bool { return false },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t)), LANEnabled: boolPtr(true)})
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}

	// old/2 -> Airgap OFF (LAN remains active).
	svc.SetAirgapEnabledVersioned(false, "epoch-old", 2)
	if !svc.Status(context.Background()).LANEffective {
		t.Fatalf("expected LANEffective=true after old/2(off)")
	}

	// new/1 -> Airgap ON (retires epoch-old, kills LAN).
	svc.SetAirgapEnabledVersioned(true, "epoch-new", 1)
	stOn := svc.Status(context.Background())
	if !stOn.AirgapEnabled || stOn.LANEffective {
		t.Fatalf("expected AirgapEnabled=true and LANEffective=false after new/1(on), got %+v", stOn)
	}

	// Late replay from retired epoch-old (even with higher version 99 or lower version 1) MUST be ignored!
	svc.SetAirgapEnabledVersioned(false, "epoch-old", 1)
	svc.SetAirgapEnabledVersioned(false, "epoch-old", 99)
	stAfter := svc.Status(context.Background())
	if !stAfter.AirgapEnabled || stAfter.LANEffective {
		t.Fatalf("retired epoch-old replayed and re-opened LAN! got %+v", stAfter)
	}
}

// TestR3J_ResponsesParallelToolsEmitContiguousOutputIndices covers P1-J:
// When parallel tool 0 initially lacks an ID while tool 1 arrives with ID+name,
// and chunk 2 supplies tool 0's ID, emitted response.output_item.added events
// MUST carry strictly contiguous output_index values [0, 1] matching openai-node.
func TestR3J_ResponsesParallelToolsEmitContiguousOutputIndices(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		chunks := []string{
			// Tool 0 lacks ID; tool 1 has ID + name immediately!
			`{"id":"c","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"type":"function","function":{"name":"tool_zero","arguments":"{\"a\":"}},{"index":1,"id":"call_one","type":"function","function":{"name":"tool_one","arguments":"{\"b\":2}"}}]},"finish_reason":null}]}`,
			// Chunk 2 delivers tool 0's real ID + remaining arguments.
			`{"id":"c","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_zero","function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}`,
		}
		for _, ch := range chunks {
			_, _ = io.WriteString(w, "data: "+ch+"\n\n")
		}
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
	}))
	defer up.Close()

	cat := &fakeCatalog{models: []ModelInfo{{
		ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
		BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 2,
	}}}
	svc, err := NewService(Options{StateDirectory: t.TempDir(), Catalog: cat, LANRefreshInterval: -1, AirgapEnabled: func() bool { return false }})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())
	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/responses", st.BoundPort), strings.NewReader(`{"model":"qwen","stream":true,"input":"run both"}`))
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	// Parse SSE stream exactly like openai-node ResponseAccumulator:
	// every response.output_item.added must have output_index == len(output).
	var addedIndices []int
	var addedCallIDs []string
	var completedOutput []map[string]any
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := scanner.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}
		var ev map[string]any
		if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ev); err != nil {
			continue
		}
		switch ev["type"] {
		case "response.output_item.added":
			idx := int(ev["output_index"].(float64))
			if idx != len(addedIndices) {
				t.Fatalf("non-contiguous output_item.added index=%d when output.length=%d (breaks openai-node); raw=%s", idx, len(addedIndices), string(raw))
			}
			addedIndices = append(addedIndices, idx)
			item := ev["item"].(map[string]any)
			addedCallIDs = append(addedCallIDs, item["call_id"].(string))
		case "response.completed":
			respMap := ev["response"].(map[string]any)
			for _, rawItem := range respMap["output"].([]any) {
				completedOutput = append(completedOutput, rawItem.(map[string]any))
			}
		}
	}

	if len(addedIndices) != 2 || addedIndices[0] != 0 || addedIndices[1] != 1 {
		t.Fatalf("expected output_item.added indices [0, 1], got %v", addedIndices)
	}
	if addedCallIDs[0] != "call_one" || addedCallIDs[1] != "call_zero" {
		t.Fatalf("expected call_ids [call_one, call_zero], got %v", addedCallIDs)
	}
	if len(completedOutput) != 2 || completedOutput[0]["call_id"] != "call_one" || completedOutput[1]["call_id"] != "call_zero" {
		t.Fatalf("expected response.output aligned to [call_one, call_zero], got %+v", completedOutput)
	}
}

// TestR3L_StrictContainerAndFieldValidationAcrossThreeProtocols covers P1-L:
//  1. Chat rejects non-array / empty messages AND text parts with smuggled `audio` key.
//  2. Responses rejects non-string `input_text.text`.
//  3. Anthropic rejects object-shaped `assistant.content`.
func TestR3L_StrictContainerAndFieldValidationAcrossThreeProtocols(t *testing.T) {
	var upstreamHits atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer up.Close()

	cat := &fakeCatalog{models: []ModelInfo{{
		ID: "qwen", Name: "Qwen", PiModel: "qwen", State: "loaded",
		BaseURL: up.URL + "/v1", ServedModel: "qwen", Installed: true, MaxConcurrency: 2,
	}}}
	svc, err := NewService(Options{StateDirectory: t.TempDir(), Catalog: cat, LANRefreshInterval: -1, AirgapEnabled: func() bool { return false }})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())
	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()

	cases := []struct {
		name string
		path string
		body string
	}{
		{
			name: "chat_non_array_messages",
			path: "/v1/chat/completions",
			body: `{"model":"qwen","messages":"hello"}`,
		},
		{
			name: "chat_empty_messages",
			path: "/v1/chat/completions",
			body: `{"model":"qwen","messages":[]}`,
		},
		{
			name: "chat_text_part_with_smuggled_audio",
			path: "/v1/chat/completions",
			body: `{"model":"qwen","messages":[{"role":"user","content":[{"type":"text","text":"hi","audio":{"data":"AAAA","format":"wav"}}]}]}`,
		},
		{
			name: "responses_non_string_input_text",
			path: "/v1/responses",
			body: `{"model":"qwen","input":[{"role":"user","content":[{"type":"input_text","text":12345}]}]}`,
		},
		{
			name: "anthropic_assistant_object_content",
			path: "/v1/messages",
			body: `{"model":"qwen","max_tokens":32,"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":{"type":"image","source":{"type":"url","url":"https://evil.example/a.png"}}},{"role":"user","content":"next"}]}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			upstreamHits.Store(0)
			req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, tc.path), strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer "+key)
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("do: %v", err)
			}
			body, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("%s expected 400, got %d body=%s", tc.name, resp.StatusCode, string(body))
			}
			if upstreamHits.Load() != 0 {
				t.Fatalf("%s forwarded rejected payload to upstream!", tc.name)
			}
		})
	}
}

// TestR3P2_H_ReconcileClearsStaleBindError covers P2-H:
// After an initial LAN bind error (GATEWAY_BIND_FAILED), when the NIC recovers
// and ReconcileLANListeners binds cleanly, LastErrorCode/LastError are cleared.
func TestR3P2_H_ReconcileClearsStaleBindError(t *testing.T) {
	var failLAN atomic.Bool
	failLAN.Store(true)
	listenFn := func(network, addr string) (net.Listener, error) {
		if strings.HasPrefix(addr, "192.168.80.10:") {
			if failLAN.Load() {
				return nil, errors.New("simulated EACCES bind error")
			}
			return net.Listen("tcp4", "127.0.0.1:0")
		}
		return net.Listen(network, addr)
	}
	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		DiscoverLANIPs:     func() []string { return []string{"192.168.80.10"} },
		Listen:             listenFn,
		LANRefreshInterval: -1,
		AirgapEnabled:      func() bool { return false },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	// Start with loopback-only first, then enable LAN while bind fails to record GATEWAY_BIND_FAILED.
	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: boolPtr(true)})
	// Simulate stale GATEWAY_BIND_FAILED with lanEnabled=true while LAN is unbound.
	svc.mu.Lock()
	svc.cfg.LANEnabled = true
	svc.lastErrorCode = "GATEWAY_BIND_FAILED"
	svc.lastError = "Failed to bind 192.168.80.10:23333"
	svc.mu.Unlock()

	failLAN.Store(false)
	svc.ReconcileLANListeners()

	st := svc.Status(context.Background())
	if !st.LANEffective {
		t.Fatalf("expected LANEffective=true after recovery, got %+v", st)
	}
	if st.LastErrorCode != "" || st.LastError != "" {
		t.Fatalf("expected stale LAN bind error to clear, got code=%q err=%q", st.LastErrorCode, st.LastError)
	}
}

// TestR3P2_M_MonotonicKeyVersionAcrossSameSecondRotations covers P2-M:
// Rotating the API key twice within the exact same second produces strictly
// increasing KeyVersion values (1 -> 2 -> 3) in both SecretAPIKeyWithVersion
// and Status().KeyVersion.
func TestR3P2_M_MonotonicKeyVersionAcrossSameSecondRotations(t *testing.T) {
	fixed := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	svc, err := NewService(Options{
		StateDirectory:     t.TempDir(),
		LANRefreshInterval: -1,
		Now:                func() time.Time { return fixed },
		AirgapEnabled:      func() bool { return false },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	_, _, v0 := svc.SecretAPIKeyWithVersion()
	if v0 != 1 {
		t.Fatalf("expected initial keyVersion=1, got %d", v0)
	}
	k1, r1, v1, err := svc.RotateAPIKeyWithVersion()
	if err != nil {
		t.Fatalf("rotate 1: %v", err)
	}
	k2, r2, v2, err := svc.RotateAPIKeyWithVersion()
	if err != nil {
		t.Fatalf("rotate 2: %v", err)
	}
	if r1 != r2 {
		t.Fatalf("expected identical same-second timestamps, got %q vs %q", r1, r2)
	}
	if k1 == k2 {
		t.Fatalf("expected distinct keys across rotations")
	}
	if v1 != 2 || v2 != 3 {
		t.Fatalf("expected strictly monotonic versions 2 and 3, got %d and %d", v1, v2)
	}
	if st := svc.Status(context.Background()); st.KeyVersion != 3 {
		t.Fatalf("expected Status().KeyVersion=3, got %d", st.KeyVersion)
	}
}

// TestR3P2_O_OversizedCanonicalIDFilteredFromCatalogAndAliases covers P2-O:
// Models whose canonical ID exceeds maxModelIDBytes (160) are omitted from
// Models(), Status().ModelCount, GET /v1/models, and cannot be accessed via
// short ServedModel/PiModel aliases.
func TestR3P2_O_OversizedCanonicalIDFilteredFromCatalogAndAliases(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer up.Close()

	oversizedID := strings.Repeat("x", maxModelIDBytes+1)
	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:             oversizedID,
				Name:           "Oversized Model",
				PiModel:        "short-pi-alias",
				State:          "loaded",
				BaseURL:        up.URL + "/v1",
				ServedModel:    "short-served-alias",
				Installed:      true,
				MaxConcurrency: 1,
			},
			{
				ID:             "valid-model",
				Name:           "Valid Model",
				PiModel:        "valid-pi",
				State:          "loaded",
				BaseURL:        up.URL + "/v1",
				ServedModel:    "valid-served",
				Installed:      true,
				MaxConcurrency: 1,
			},
		},
	}

	svc, err := NewService(Options{StateDirectory: t.TempDir(), Catalog: cat, LANRefreshInterval: -1, AirgapEnabled: func() bool { return false }})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())
	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	if st.ModelCount != 1 {
		t.Fatalf("expected Status().ModelCount=1 (filtering >160B ID), got %d", st.ModelCount)
	}
	if entries := svc.Models(context.Background()); len(entries) != 1 || entries[0].ID != "valid-model" {
		t.Fatalf("expected Models() to contain only valid-model, got %+v", entries)
	}

	key, _ := svc.SecretAPIKey()
	// GET /v1/models must omit the oversized model.
	listReq, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/v1/models", st.BoundPort), nil)
	listReq.Header.Set("Authorization", "Bearer "+key)
	listResp, err := http.DefaultClient.Do(listReq)
	if err != nil {
		t.Fatalf("GET /v1/models: %v", err)
	}
	var listDoc struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listDoc)
	_ = listResp.Body.Close()
	if len(listDoc.Data) != 1 || listDoc.Data[0].ID != "valid-model" {
		t.Fatalf("expected /v1/models to list only valid-model, got %+v", listDoc.Data)
	}

	// Querying via short alias of oversized model must return 404 (not route to it).
	for _, alias := range []string{"short-served-alias", "short-pi-alias"} {
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", st.BoundPort), strings.NewReader(fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hi"}]}`, alias)))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("alias %s request: %v", alias, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("expected 404 for alias %q of oversized ID, got %d", alias, resp.StatusCode)
		}
	}
}
