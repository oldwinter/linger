package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/base64"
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
	"syscall"
	"testing"
	"time"
)

type hookCatalog struct {
	mu             sync.Mutex
	models         []ModelInfo
	onAcquireLease func(piModel string, c *hookCatalog)
	activeLeases   atomic.Int32
}

func (c *hookCatalog) ListModels(_ context.Context) []ModelInfo {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]ModelInfo, len(c.models))
	copy(out, c.models)
	return out
}

func (c *hookCatalog) ResolveModel(ctx context.Context, requestedID string) (ModelInfo, bool) {
	m, ok, amb := ResolveUniqueModel(c.ListModels(ctx), requestedID)
	if !ok || amb {
		return ModelInfo{}, false
	}
	return m, true
}

func (c *hookCatalog) EnsureLoaded(_ context.Context, _ string) error { return nil }

func (c *hookCatalog) AcquireLease(piModel string) (func(), bool) {
	c.activeLeases.Add(1)
	if c.onAcquireLease != nil {
		c.onAcquireLease(piModel, c)
	}
	var once sync.Once
	return func() {
		once.Do(func() { c.activeLeases.Add(-1) })
	}, true
}

// TestR2A_ModelIdentityDriftQueueAndPostLeaseFailClosed covers P0-A:
//  1. Hidden A (ServedModel="beta") + Exposed B (ID="beta") on same URL;
//     removing B while a request is queued must fail closed (404) across all
//     3 protocols instead of falling back to alias "beta" on hidden A.
//  2. Removing B or changing B's PiModel during AcquireLease must fail closed
//     and immediately release the lease (never reusing stale endpoints).
//  3. Cross-tier alias collision (PiModel on X vs ServedModel on Y) returns 400.
func TestR2A_ModelIdentityDriftQueueAndPostLeaseFailClosed(t *testing.T) {
	t.Run("queued_removal_never_falls_back_to_hidden_alias", func(t *testing.T) {
		var sawMu sync.Mutex
		var seenServed []string
		firstInUpstream := make(chan struct{}, 1)
		releaseFirst := make(chan struct{})

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			served, _ := body["model"].(string)
			sawMu.Lock()
			seenServed = append(seenServed, served)
			isFirst := len(seenServed) == 1
			sawMu.Unlock()
			if isFirst {
				select {
				case firstInUpstream <- struct{}{}:
				default:
				}
				<-releaseFirst
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"`+served+`","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
		}))
		defer upstream.Close()

		sharedURL := upstream.URL + "/v1"
		for _, tc := range []struct {
			name string
			path string
			body string
		}{
			{"chat", "/v1/chat/completions", `{"model":"beta","messages":[{"role":"user","content":"hi"}]}`},
			{"responses", "/v1/responses", `{"model":"beta","input":"hi"}`},
			{"messages", "/v1/messages", `{"model":"beta","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				sawMu.Lock()
				seenServed = nil
				sawMu.Unlock()
				releaseFirst = make(chan struct{})
				firstInUpstream = make(chan struct{}, 1)

				cat := &hookCatalog{
					models: []ModelInfo{
						{
							ID:             "alpha",
							Name:           "Alpha Hidden",
							PiModel:        "localmodels-lib-alpha/alpha",
							State:          "loaded",
							BaseURL:        sharedURL,
							ServedModel:    "beta", // Alias collides with B's canonical ID!
							MaxConcurrency: 1,
							Installed:      true,
						},
						{
							ID:             "beta",
							Name:           "Beta Exposed",
							PiModel:        "localmodels-lib-beta/b-served",
							State:          "loaded",
							BaseURL:        sharedURL,
							ServedModel:    "B-served",
							MaxConcurrency: 1,
							Installed:      true,
						},
					},
				}
				svc, baseURL, key := startGatewayForTest(t, Options{
					Catalog:      cat,
					MaxWaiters:   2,
					QueueTimeout: 2 * time.Second,
				})
				if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
					ModelExposure: map[string]bool{"alpha": false, "beta": true},
				}); err != nil {
					t.Fatalf("hide alpha: %v", err)
				}

				send := func() int {
					req, _ := http.NewRequest(http.MethodPost, baseURL+tc.path, strings.NewReader(tc.body))
					req.Header.Set("Authorization", "Bearer "+key)
					resp, err := http.DefaultClient.Do(req)
					if err != nil {
						t.Fatalf("POST %s: %v", tc.path, err)
					}
					_ = resp.Body.Close()
					return resp.StatusCode
				}

				done1 := make(chan int, 1)
				go func() { done1 <- send() }()
				<-firstInUpstream

				done2 := make(chan int, 1)
				go func() { done2 <- send() }()
				time.Sleep(40 * time.Millisecond)

				// Remove B while request 2 is waiting in the queue.
				cat.mu.Lock()
				cat.models = cat.models[:1] // Only hidden alpha remains!
				cat.mu.Unlock()

				close(releaseFirst)
				if c1 := <-done1; c1 != http.StatusOK {
					t.Fatalf("req1 expected 200, got %d", c1)
				}
				if c2 := <-done2; c2 != http.StatusNotFound {
					t.Fatalf("%s req2 expected 404 after canonical model removed, got %d", tc.name, c2)
				}
				sawMu.Lock()
				if len(seenServed) != 1 || seenServed[0] != "B-served" {
					t.Fatalf("hidden model was invoked! seenServed=%v", seenServed)
				}
				sawMu.Unlock()
			})
		}
	})

	t.Run("post_lease_removal_and_pimodel_drift_fail_closed", func(t *testing.T) {
		var upstreamHits atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
		}))
		defer upstream.Close()

		for _, mode := range []string{"remove_on_lease", "drift_pimodel_on_lease"} {
			t.Run(mode, func(t *testing.T) {
				cat := &hookCatalog{
					models: []ModelInfo{{
						ID:             "m",
						Name:           "Model M",
						PiModel:        "localmodels-lib-m/v1",
						State:          "loaded",
						BaseURL:        upstream.URL + "/v1",
						ServedModel:    "m-v1",
						MaxConcurrency: 2,
						Installed:      true,
					}},
					onAcquireLease: func(_ string, c *hookCatalog) {
						c.mu.Lock()
						defer c.mu.Unlock()
						if mode == "remove_on_lease" {
							c.models = nil
						} else if len(c.models) > 0 {
							c.models[0].PiModel = "localmodels-lib-other/v2"
						}
					},
				}
				_, baseURL, key := startGatewayForTest(t, Options{Catalog: cat})
				req, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`))
				req.Header.Set("Authorization", "Bearer "+key)
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("POST: %v", err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode == http.StatusOK {
					t.Fatalf("%s expected non-200 fail-closed, got 200", mode)
				}
				if active := cat.activeLeases.Load(); active != 0 {
					t.Fatalf("%s leaked lease: active=%d", mode, active)
				}
				if hits := upstreamHits.Load(); hits != 0 {
					t.Fatalf("%s unexpectedly called upstream (%d hits)", mode, hits)
				}
			})
		}
	})

	t.Run("cross_tier_alias_collision_is_ambiguous", func(t *testing.T) {
		models := []ModelInfo{
			{ID: "x", PiModel: "shared-alias", ServedModel: "served-x", Installed: true},
			{ID: "y", PiModel: "pi-y", ServedModel: "shared-alias", Installed: true},
		}
		_, found, amb := ResolveUniqueModel(models, "shared-alias")
		if found || !amb {
			t.Fatalf("expected cross-tier alias collision to fail closed as ambiguous, got found=%v amb=%v", found, amb)
		}
	})
}

// TestR2B_AirgapDuringPortRebindDrainImmediatelyCutsLANStream covers P0-B:
// Entering Airgap while a port rebind is in its 5s graceful drain MUST NOT wait
// on lifecycleMu and MUST immediately kill draining LAN SSE streams while
// keeping active loopback streams intact.
func TestR2B_AirgapDuringPortRebindDrainImmediatelyCutsLANStream(t *testing.T) {
	loopReady := make(chan struct{}, 1)
	loopRelease := make(chan struct{})
	lanStarted := make(chan struct{}, 1)
	lanCancelled := make(chan struct{}, 1)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		isLAN := bytes.Contains(raw, []byte("lan-drain-probe"))
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"init"}}]}`+"\n\n")
		if flusher != nil {
			flusher.Flush()
		}
		if isLAN {
			select {
			case lanStarted <- struct{}{}:
			default:
			}
			ticker := time.NewTicker(20 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-r.Context().Done():
					select {
					case lanCancelled <- struct{}{}:
					default:
					}
					return
				case <-ticker.C:
					_, _ = io.WriteString(w, `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"tick"}}]}`+"\n\n")
					if flusher != nil {
						flusher.Flush()
					}
				}
			}
		}
		select {
		case loopReady <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			return
		case <-loopRelease:
		}
		_, _ = io.WriteString(w, `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"-done"},"finish_reason":"stop"}]}`+"\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	defer upstream.Close()

	portA := freeLoopbackPort(t)
	portB := freeLoopbackPort(t)
	for portB == portA {
		portB = freeLoopbackPort(t)
	}
	var airgapOn atomic.Bool
	listenFn, getLANAddr := mockLANListen("192.168.1.50")
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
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
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &portA, LANEnabled: &lanOn}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	key, _ := svc.SecretAPIKey()
	lanAddr := getLANAddr()

	loopBodyCh := make(chan string, 1)
	loopErrCh := make(chan error, 1)
	go func() {
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", portA), strings.NewReader(`{"model":"m","stream":true,"messages":[{"role":"user","content":"loop-probe"}]}`))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			loopErrCh <- err
			return
		}
		b, rErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if rErr != nil {
			loopErrCh <- rErr
			return
		}
		loopBodyCh <- string(b)
	}()

	lanDone := make(chan struct{})
	go func() {
		defer close(lanDone)
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://%s/v1/chat/completions", lanAddr), strings.NewReader(`{"model":"m","stream":true,"messages":[{"role":"user","content":"lan-drain-probe"}]}`))
		req.Host = fmt.Sprintf("192.168.1.50:%d", portA)
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err == nil && resp != nil {
			_, _ = io.ReadAll(resp.Body)
			_ = resp.Body.Close()
		}
	}()

	<-loopReady
	<-lanStarted

	// Trigger port rebind -> enters 5s graceful drain holding lifecycleMu.
	rebindDone := make(chan error, 1)
	go func() {
		_, uErr := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &portB})
		rebindDone <- uErr
	}()
	time.Sleep(50 * time.Millisecond)

	// Enable Airgap DURING the drain: must return immediately (<250ms) and cut LAN immediately!
	airgapStart := time.Now()
	airgapOn.Store(true)
	svc.SetAirgapEnabled(true)
	if elapsed := time.Since(airgapStart); elapsed > 500*time.Millisecond {
		t.Fatalf("SetAirgapEnabled(true) blocked on drain (%v)", elapsed)
	}

	select {
	case <-lanCancelled:
	case <-time.After(1 * time.Second):
		t.Fatalf("draining LAN stream was NOT canceled immediately when Airgap activated")
	}
	<-lanDone

	// Release loopback stream and ensure it completed cleanly AND portB came up without LAN!
	close(loopRelease)
	select {
	case err := <-loopErrCh:
		t.Fatalf("loopback stream disrupted during drain+Airgap: %v", err)
	case body := <-loopBodyCh:
		if !strings.Contains(body, "-done") || !strings.Contains(body, "[DONE]") {
			t.Fatalf("loopback stream did not complete cleanly: %s", body)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for loopback stream")
	}

	if err := <-rebindDone; err != nil {
		t.Fatalf("rebind returned error: %v", err)
	}
	snap := svc.Status(context.Background())
	if !snap.Running || snap.BoundPort != portB || snap.LANEffective || !snap.AirgapLANSuspended {
		t.Fatalf("expected loopback-only running on portB with Airgap LAN suspended, got %+v", snap)
	}
}

// TestR2C_UpstreamErrorEventsNullEmptyAndStringErrors covers P0-C across all 3 protocols.
func TestR2C_UpstreamErrorEventsNullEmptyAndStringErrors(t *testing.T) {
	var mode atomic.Value
	mode.Store("empty_error_event")

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		flusher, _ := w.(http.Flusher)
		switch mode.Load().(string) {
		case "empty_error_event":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "event: error\ndata:\n\ndata: [DONE]\n\n")
		case "type_error_event":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: {\"type\":\"error\",\"message\":\"backend exploded\"}\n\ndata: [DONE]\n\n")
		case "data_null_then_done":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: null\n\ndata: [DONE]\n\n")
		case "done_only_no_choices":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
		case "nonstream_null":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, "null")
		case "nonstream_empty_obj":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, "{}")
		case "nonstream_string_error":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"error":"boom"}`)
		}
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

	post := func(path, body string) (int, string) {
		req, _ := http.NewRequest(http.MethodPost, baseURL+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode, string(b)
	}

	for _, m := range []string{"empty_error_event", "type_error_event", "data_null_then_done", "done_only_no_choices"} {
		mode.Store(m)
		t.Run("stream_"+m, func(t *testing.T) {
			_, chatOut := post("/v1/chat/completions", `{"model":"m","stream":true,"messages":[{"role":"user","content":"hi"}]}`)
			if strings.Contains(chatOut, "data: [DONE]") || !strings.Contains(chatOut, `"error"`) {
				t.Fatalf("chat %s expected error frame without [DONE], got:\n%s", m, chatOut)
			}
			_, respOut := post("/v1/responses", `{"model":"m","stream":true,"input":"hi"}`)
			if strings.Contains(respOut, "event: response.completed") || !strings.Contains(respOut, "event: response.failed") {
				t.Fatalf("responses %s expected response.failed without completed, got:\n%s", m, respOut)
			}
			_, anthOut := post("/v1/messages", `{"model":"m","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"hi"}]}`)
			if strings.Contains(anthOut, "event: message_stop") || !strings.Contains(anthOut, "event: error") {
				t.Fatalf("anthropic %s expected error without message_stop, got:\n%s", m, anthOut)
			}
		})
	}

	for _, m := range []string{"nonstream_null", "nonstream_empty_obj", "nonstream_string_error"} {
		mode.Store(m)
		t.Run(m, func(t *testing.T) {
			for _, tc := range []struct {
				path string
				body string
			}{
				{"/v1/chat/completions", `{"model":"m","messages":[{"role":"user","content":"hi"}]}`},
				{"/v1/responses", `{"model":"m","input":"hi"}`},
				{"/v1/messages", `{"model":"m","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}`},
			} {
				code, out := post(tc.path, tc.body)
				if code != http.StatusBadGateway {
					t.Fatalf("%s %s expected 502, got %d: %s", m, tc.path, code, out)
				}
			}
		})
	}
}

// TestR2D_UnservedSocketNeverLeaksOnSecondLANError covers P1-D.
func TestR2D_UnservedSocketNeverLeaksOnSecondLANError(t *testing.T) {
	port := freeLoopbackPort(t)
	var lan1Addr string
	listenFn := func(network, addr string) (net.Listener, error) {
		host, _, _ := net.SplitHostPort(addr)
		switch host {
		case "192.168.1.50":
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err == nil {
				lan1Addr = ln.Addr().String()
			}
			return ln, err
		case "192.168.1.51":
			return nil, &net.OpError{Op: "listen", Net: "tcp4", Err: syscall.EADDRINUSE}
		default:
			return net.Listen(network, addr)
		}
	}

	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		DiscoverLANIPs: func() []string { return []string{"192.168.1.50", "192.168.1.51"} },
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
	if _, err := svc.Start(); !isGatewayErrCode(err, ErrCodePortInUse) {
		t.Fatalf("expected %s, got %v", ErrCodePortInUse, err)
	}
	if lan1Addr == "" {
		t.Fatalf("expected first LAN listener to have been created")
	}
	for _, addr := range []string{fmt.Sprintf("127.0.0.1:%d", port), lan1Addr} {
		conn, dErr := net.DialTimeout("tcp4", addr, 150*time.Millisecond)
		if dErr == nil {
			_ = conn.Close()
			t.Fatalf("leaked un-Serve()d listener still accepting TCP on %s", addr)
		}
	}
}

// TestR2E_ClosePreemptingStartNeverDivergesDiskEnabled covers P1-E.
func TestR2E_ClosePreemptingStartNeverDivergesDiskEnabled(t *testing.T) {
	dir := t.TempDir()
	port := freeLoopbackPort(t)
	inListen := make(chan struct{}, 1)
	releaseListen := make(chan struct{})
	var boundLoopAddr string

	svc, err := NewService(Options{
		StateDirectory: dir,
		Listen: func(network, addr string) (net.Listener, error) {
			inListen <- struct{}{}
			<-releaseListen
			ln, err := net.Listen(network, addr)
			if err == nil {
				boundLoopAddr = ln.Addr().String()
			}
			return ln, err
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("set port: %v", err)
	}

	startErrCh := make(chan error, 1)
	go func() {
		_, sErr := svc.Start()
		startErrCh <- sErr
	}()
	<-inListen

	// Preempt Start with Close() while Start is inside net.Listen!
	closeDone := make(chan struct{})
	go func() {
		defer close(closeDone)
		svc.Close(context.Background())
	}()
	time.Sleep(30 * time.Millisecond)
	close(releaseListen)

	startErr := <-startErrCh
	<-closeDone

	if !isGatewayErrCode(startErr, "GATEWAY_CLOSED") {
		t.Fatalf("expected Start preempted by Close to return GATEWAY_CLOSED, got %v", startErr)
	}
	diskCfg, err := loadConfig(dir)
	if err != nil {
		t.Fatalf("loadConfig: %v", err)
	}
	if diskCfg.Enabled {
		t.Fatalf("disk config diverged with enabled=true after Close preempted Start")
	}
	if boundLoopAddr != "" {
		if conn, dErr := net.DialTimeout("tcp4", boundLoopAddr, 100*time.Millisecond); dErr == nil {
			_ = conn.Close()
			t.Fatalf("socket leaked after Close preempted Start: %s", boundLoopAddr)
		}
	}
}

// TestR2F_LANReverifiesDiskSecretPermissionsAndConsistency covers P1-F.
func TestR2F_LANReverifiesDiskSecretPermissionsAndConsistency(t *testing.T) {
	dir := t.TempDir()
	port := freeLoopbackPort(t)
	var airgapOn atomic.Bool
	listenFn, _ := mockLANListen("192.168.1.50")

	svc, err := NewService(Options{
		StateDirectory: dir,
		AirgapEnabled:  func() bool { return airgapOn.Load() },
		DiscoverLANIPs: func() []string { return []string{"192.168.1.50"} },
		Listen:         listenFn,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("set port: %v", err)
	}
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}

	// Tamper disk secret file with a different valid key (or 0644 on Unix).
	origKey, _ := svc.SecretAPIKey()
	otherKey, _ := GenerateAPIKey()
	otherRaw, _ := json.Marshal(Secret{Schema: SecretSchema, APIKey: otherKey, RotatedAt: "2026-12-21T00:00:00Z"})
	if err := os.WriteFile(filepath.Join(dir, SecretFileName), otherRaw, 0o600); err != nil {
		t.Fatalf("tamper secret: %v", err)
	}

	lanOn := true
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &lanOn}); !isGatewayErrCode(err, ErrCodeAuthRequiredForLAN) {
		t.Fatalf("expected %s when disk secret mismatched, got %v", ErrCodeAuthRequiredForLAN, err)
	}
	// Restore matching secret, enable LAN cleanly, then enter Airgap, chmod 0644, and exit Airgap!
	origRaw, _ := json.Marshal(Secret{Schema: SecretSchema, APIKey: origKey, RotatedAt: "2026-12-21T00:00:00Z"})
	if err := os.WriteFile(filepath.Join(dir, SecretFileName), origRaw, 0o600); err != nil {
		t.Fatalf("restore secret: %v", err)
	}
	if snap, err := svc.UpdateConfig(context.Background(), ConfigPatch{LANEnabled: &lanOn}); err != nil || !snap.LANEffective {
		t.Fatalf("expected LAN to enable with intact secret: err=%v snap=%+v", err, snap)
	}

	airgapOn.Store(true)
	svc.SetAirgapEnabled(true)

	if runtime.GOOS != "windows" {
		if err := os.Chmod(filepath.Join(dir, SecretFileName), 0o644); err != nil {
			t.Fatalf("chmod 0644: %v", err)
		}
	} else {
		if err := os.WriteFile(filepath.Join(dir, SecretFileName), otherRaw, 0o600); err != nil {
			t.Fatalf("overwrite secret: %v", err)
		}
	}

	airgapOn.Store(false)
	svc.SetAirgapEnabled(false)
	snap := svc.Status(context.Background())
	if snap.LANEffective || snap.LastErrorCode != ErrCodeAuthRequiredForLAN || !snap.Running {
		t.Fatalf("expected LAN restore refused fail-closed while loopback stays running, got %+v", snap)
	}
}

// TestR2G_OutOfOrderAirgapSyncVersionIgnored covers P1-G (Go side).
func TestR2G_OutOfOrderAirgapSyncVersionIgnored(t *testing.T) {
	port := freeLoopbackPort(t)
	listenFn, _ := mockLANListen("192.168.1.50")
	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
		AirgapEnabled:  func() bool { return false },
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
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}

	ctrl := httptest.NewServer(svc.ControlHTTPHandler())
	defer ctrl.Close()

	sendSync := func(body string) StatusSnapshot {
		resp, err := http.Post(ctrl.URL+"/v1/unified-gateway/airgap-sync", "application/json", strings.NewReader(body))
		if err != nil || resp.StatusCode != http.StatusOK {
			t.Fatalf("airgap-sync %s failed: err=%v resp=%v", body, err, resp)
		}
		var env struct {
			Data StatusSnapshot `json:"data"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&env)
		_ = resp.Body.Close()
		return env.Data
	}

	// Apply newer version 2 (disabled), then deliver stale version 1 (enabled) -> MUST be ignored!
	snap := sendSync(`{"enabled":false,"version":2,"epoch":"epoch-1"}`)
	if snap.AirgapEnabled || !snap.LANEffective {
		t.Fatalf("expected v2 airgap=false, got %+v", snap)
	}
	snap = sendSync(`{"enabled":true,"version":1,"epoch":"epoch-1"}`)
	if snap.AirgapEnabled || !snap.LANEffective {
		t.Fatalf("stale v1 airgap=true overwrote newer v2 state: %+v", snap)
	}
	// New epoch (Desktop restart) resets sequence cleanly and applies!
	snap = sendSync(`{"enabled":true,"version":1,"epoch":"epoch-2"}`)
	if !snap.AirgapEnabled || snap.LANEffective {
		t.Fatalf("expected new epoch v1 airgap=true to apply, got %+v", snap)
	}
}

// TestR2H_NonTransientLANErrorUnboundURLsAndNICRefresh covers P1-H.
func TestR2H_NonTransientLANErrorUnboundURLsAndNICRefresh(t *testing.T) {
	t.Run("non_transient_eacces_fails_and_unbound_omits_fake_urls", func(t *testing.T) {
		port := freeLoopbackPort(t)
		svc, err := NewService(Options{
			StateDirectory: t.TempDir(),
			DiscoverLANIPs: func() []string { return []string{"192.168.1.50"} },
			Listen: func(network, addr string) (net.Listener, error) {
				if strings.HasPrefix(addr, "192.168.1.50:") {
					return nil, &net.OpError{Op: "listen", Net: "tcp4", Err: syscall.EACCES}
				}
				return net.Listen(network, addr)
			},
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())

		lanOn := true
		snap, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port, LANEnabled: &lanOn})
		if err != nil {
			t.Fatalf("stopped config update: %v", err)
		}
		if len(snap.LANBaseURLs) != 0 {
			t.Fatalf("stopped gateway must not advertise fake unbound LAN URLs: %+v", snap.LANBaseURLs)
		}
		if _, err := svc.Start(); !isGatewayErrCode(err, "GATEWAY_BIND_FAILED") {
			t.Fatalf("expected EACCES to fail with GATEWAY_BIND_FAILED, got %v", err)
		}
	})

	t.Run("nic_ip_change_reconciles_listeners_and_host_allowlist", func(t *testing.T) {
		port := freeLoopbackPort(t)
		var ipMu sync.Mutex
		currentIPs := []string{"192.168.1.50"}
		var dialByIP sync.Map

		svc, err := NewService(Options{
			StateDirectory: t.TempDir(),
			DiscoverLANIPs: func() []string {
				ipMu.Lock()
				defer ipMu.Unlock()
				out := make([]string, len(currentIPs))
				copy(out, currentIPs)
				return out
			},
			Listen: func(network, addr string) (net.Listener, error) {
				host, _, _ := net.SplitHostPort(addr)
				if host != "127.0.0.1" {
					ln, lErr := net.Listen("tcp4", "127.0.0.1:0")
					if lErr == nil {
						dialByIP.Store(host, ln.Addr().String())
					}
					return ln, lErr
				}
				return net.Listen(network, addr)
			},
			LANRefreshInterval: -1, // Drive refresh deterministically via Status/ReconcileLANListeners.
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		defer svc.Close(context.Background())

		lanOn := true
		if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port, LANEnabled: &lanOn}); err != nil {
			t.Fatalf("UpdateConfig: %v", err)
		}
		if _, err := svc.Start(); err != nil {
			t.Fatalf("Start: %v", err)
		}
		key, _ := svc.SecretAPIKey()
		oldAddrRaw, _ := dialByIP.Load("192.168.1.50")
		oldAddr := oldAddrRaw.(string)

		// Network roams from 192.168.1.50 -> 192.168.1.99.
		ipMu.Lock()
		currentIPs = []string{"192.168.1.99"}
		ipMu.Unlock()

		snap := svc.Status(context.Background())
		if !snap.LANEffective || len(snap.LANAddresses) != 1 || snap.LANAddresses[0] != "192.168.1.99" {
			t.Fatalf("expected reconciled LAN IP 192.168.1.99, got %+v", snap)
		}
		// Old LAN socket must be closed.
		if conn, dErr := net.DialTimeout("tcp4", oldAddr, 100*time.Millisecond); dErr == nil {
			_ = conn.Close()
			t.Fatalf("stale LAN listener on 192.168.1.50 still open at %s", oldAddr)
		}
		// New LAN IP works with its Host header, old IP Host is rejected 403!
		newAddrRaw, _ := dialByIP.Load("192.168.1.99")
		newAddr := newAddrRaw.(string)
		reqOK, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://%s/v1/models", newAddr), nil)
		reqOK.Host = fmt.Sprintf("192.168.1.99:%d", port)
		reqOK.Header.Set("Authorization", "Bearer "+key)
		respOK, err := http.DefaultClient.Do(reqOK)
		if err != nil || respOK.StatusCode != http.StatusOK {
			t.Fatalf("new LAN listener expected 200, err=%v resp=%v", err, respOK)
		}
		_ = respOK.Body.Close()

		reqOldHost, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/v1/models", port), nil)
		reqOldHost.Host = fmt.Sprintf("192.168.1.50:%d", port)
		reqOldHost.Header.Set("Authorization", "Bearer "+key)
		respOld, err := http.DefaultClient.Do(reqOldHost)
		if err != nil {
			t.Fatalf("old Host request: %v", err)
		}
		_ = respOld.Body.Close()
		if respOld.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for removed LAN IP Host header, got %d", respOld.StatusCode)
		}
	})
}

// TestR2I_ResponsesLengthTruncationMarksToolCallIncomplete covers P1-I.
func TestR2I_ResponsesLengthTruncationMarksToolCallIncomplete(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		_ = json.NewDecoder(r.Body).Decode(&req)
		if stream, _ := req["stream"].(bool); stream {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			_, _ = io.WriteString(w, `data: {"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call_trunc","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tok"}}]},"finish_reason":"length"}]}`+"\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			if flusher != nil {
				flusher.Flush()
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","tool_calls":[{"id":"call_trunc","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tok"}}]},"finish_reason":"length"}]}`)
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
				MaxConcurrency: 2,
				Installed:      true,
			}},
		},
	})

	// Non-stream length truncation on tool call.
	reqNS, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/responses", strings.NewReader(`{"model":"m","input":"hi"}`))
	reqNS.Header.Set("Authorization", "Bearer "+key)
	respNS, err := http.DefaultClient.Do(reqNS)
	if err != nil {
		t.Fatalf("non-stream POST: %v", err)
	}
	var nsObj map[string]any
	_ = json.NewDecoder(respNS.Body).Decode(&nsObj)
	_ = respNS.Body.Close()
	if nsObj["status"] != "incomplete" {
		t.Fatalf("expected non-stream status=incomplete, got %+v", nsObj)
	}
	outItems := asSlice(nsObj["output"])
	if len(outItems) != 1 || outItems[0].(map[string]any)["status"] != "incomplete" {
		t.Fatalf("expected truncated function_call item status=incomplete, got %+v", outItems)
	}

	// Stream length truncation on tool call: MUST NOT emit arguments.done or completed!
	reqS, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/responses", strings.NewReader(`{"model":"m","stream":true,"input":"hi"}`))
	reqS.Header.Set("Authorization", "Bearer "+key)
	respS, err := http.DefaultClient.Do(reqS)
	if err != nil {
		t.Fatalf("stream POST: %v", err)
	}
	sseRaw, _ := io.ReadAll(respS.Body)
	_ = respS.Body.Close()
	sseText := string(sseRaw)
	if strings.Contains(sseText, "response.function_call_arguments.done") || strings.Contains(sseText, "event: response.completed") {
		t.Fatalf("truncated Responses stream illegally emitted arguments.done or completed:\n%s", sseText)
	}
	if !strings.Contains(sseText, "event: response.incomplete") || !strings.Contains(sseText, `"status":"incomplete"`) {
		t.Fatalf("expected response.incomplete with incomplete tool item:\n%s", sseText)
	}
}

// TestR2J_LateToolIDAndAnthropicClosedToolTail covers P1-J.
func TestR2J_LateToolIDAndAnthropicClosedToolTail(t *testing.T) {
	var scenario atomic.Value
	scenario.Store("late_id")

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		var chunks []string
		if scenario.Load().(string) == "late_id" {
			chunks = []string{
				`{"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"type":"function","function":{"name":"get_weather","arguments":"{\"city\":"}}]}}]}`,
				`{"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_real_999","function":{"arguments":"\"Kyoto\"}"}}]},"finish_reason":"tool_calls"}]}`,
			}
		} else {
			chunks = []string{
				`{"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"toolu_open","type":"function","function":{"name":"fn","arguments":"{\"a\":"}}]}}]}`,
				`{"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"interleaved text"}}]}`,
				`{"id":"c","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}`,
			}
		}
		for _, ch := range chunks {
			_, _ = io.WriteString(w, "data: "+ch+"\n\n")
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

	postSSE := func(path, body string) string {
		req, _ := http.NewRequest(http.MethodPost, baseURL+path, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return string(b)
	}

	// 1. Late real tool ID preserved across all 3 protocols with ZERO synthetic ID!
	scenario.Store("late_id")
	chatSSE := postSSE("/v1/chat/completions", `{"model":"m","stream":true,"messages":[{"role":"user","content":"go"}]}`)
	if !strings.Contains(chatSSE, `"call_real_999"`) {
		t.Fatalf("chat lost late real tool ID:\n%s", chatSSE)
	}
	// Ensure no second distinct tool ID was emitted in Chat.
	seenChatIDs := map[string]struct{}{}
	for _, line := range strings.Split(chatSSE, "\n") {
		if !strings.HasPrefix(line, "data: {") {
			continue
		}
		var ch map[string]any
		_ = json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &ch)
		for _, c := range asSlice(ch["choices"]) {
			delta, _ := c.(map[string]any)["delta"].(map[string]any)
			for _, tc := range asSlice(delta["tool_calls"]) {
				if id, _ := tc.(map[string]any)["id"].(string); id != "" {
					seenChatIDs[id] = struct{}{}
				}
			}
		}
	}
	if len(seenChatIDs) != 1 {
		t.Fatalf("expected single real tool ID in chat SSE, got %v", seenChatIDs)
	}

	respSSE := postSSE("/v1/responses", `{"model":"m","stream":true,"input":"go"}`)
	if !strings.Contains(respSSE, `"call_id":"call_real_999"`) {
		t.Fatalf("responses lost late real tool call_id:\n%s", respSSE)
	}

	anthSSE := postSSE("/v1/messages", `{"model":"m","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"go"}]}`)
	if !strings.Contains(anthSSE, `"id":"call_real_999"`) {
		t.Fatalf("anthropic lost late real tool ID:\n%s", anthSSE)
	}

	// 2. Anthropic closed-tool late tail MUST emit event: error (NEVER drop tail + message_stop!).
	scenario.Store("closed_tool_tail")
	anthTail := postSSE("/v1/messages", `{"model":"m","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"go"}]}`)
	if strings.Contains(anthTail, "event: message_stop") || !strings.Contains(anthTail, "event: error") {
		t.Fatalf("anthropic silently dropped late tool tail instead of failing:\n%s", anthTail)
	}
}

type failingResponseWriter struct {
	hdr        http.Header
	statusCode int
	failWrite  bool
}

func (w *failingResponseWriter) Header() http.Header {
	if w.hdr == nil {
		w.hdr = http.Header{}
	}
	return w.hdr
}

func (w *failingResponseWriter) WriteHeader(code int) { w.statusCode = code }

func (w *failingResponseWriter) Write(p []byte) (int, error) {
	if w.failWrite {
		return 0, errors.New("broken pipe")
	}
	return len(p), nil
}

// TestR2K_HeaderTimeoutErrorBodyTimeoutAndClientWriteFailureMetrics covers P1-K.
func TestR2K_HeaderTimeoutErrorBodyTimeoutAndClientWriteFailureMetrics(t *testing.T) {
	var upstreamMode atomic.Value
	upstreamMode.Store("stall_headers")
	upstreamCancelled := make(chan struct{}, 4)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		switch upstreamMode.Load().(string) {
		case "stall_headers":
			<-r.Context().Done()
			upstreamCancelled <- struct{}{}
		case "stall_error_body":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			<-r.Context().Done()
			upstreamCancelled <- struct{}{}
		case "ok_nonstream":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}]}`)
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
			MaxConcurrency: 2,
			Installed:      true,
		}},
	}
	svc, baseURL, key := startGatewayForTest(t, Options{
		Catalog:             cat,
		UpstreamIdleTimeout: 80 * time.Millisecond,
	})

	for _, m := range []string{"stall_headers", "stall_error_body"} {
		upstreamMode.Store(m)
		t.Run(m, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, baseURL+"/v1/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`))
			req.Header.Set("Authorization", "Bearer "+key)
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("POST: %v", err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusGatewayTimeout {
				t.Fatalf("%s expected 504 Gateway Timeout, got %d", m, resp.StatusCode)
			}
			select {
			case <-upstreamCancelled:
			case <-time.After(1 * time.Second):
				t.Fatalf("%s did not cancel stalled upstream", m)
			}
			if active := cat.activeLeases.Load(); active != 0 {
				t.Fatalf("%s leaked lease: %d", m, active)
			}
		})
	}

	// Non-stream client write failure MUST NOT record 200 complete!
	upstreamMode.Store("ok_nonstream")
	fw := &failingResponseWriter{failWrite: true}
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/v1/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hi"}]}`))
	svc.handleChatCompletions(fw, req, "local")
	metrics := svc.Metrics()
	last := metrics.Recent[len(metrics.Recent)-1]
	if last.Status == http.StatusOK || last.State == "complete" {
		t.Fatalf("failed non-stream client write was misrecorded as 200 complete: %+v", last)
	}
}

// TestR2L_MultimodalBypassShapesAndMagicByteForgery covers P1-L.
func TestR2L_MultimodalBypassShapesAndMagicByteForgery(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"vl","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer upstream.Close()

	_, baseURL, key := startGatewayForTest(t, Options{
		Catalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:             "vl",
				Name:           "Vision",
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

	validPNG := "iVBORw0KGgo=" // 8-byte valid PNG header
	forgedPNG := base64.StdEncoding.EncodeToString([]byte("<svg xmlns='http://www.w3.org/2000/svg'/>"))

	cases := []struct {
		name string
		path string
		body map[string]any
	}{
		{
			"chat_object_shaped_content_remote_url",
			"/v1/chat/completions",
			map[string]any{"model": "vl", "messages": []map[string]any{{"role": "user", "content": map[string]any{"type": "image_url", "image_url": map[string]any{"url": "https://evil.example/leak.png"}}}}},
		},
		{
			"chat_message_level_audio",
			"/v1/chat/completions",
			map[string]any{"model": "vl", "messages": []map[string]any{{"role": "user", "content": "hi", "audio": map[string]any{"data": "AAAA"}}}},
		},
		{
			"chat_top_level_audio",
			"/v1/chat/completions",
			map[string]any{"model": "vl", "audio": map[string]any{"format": "wav"}, "messages": []map[string]any{{"role": "user", "content": "hi"}}},
		},
		{
			"chat_forged_png_magic_bytes",
			"/v1/chat/completions",
			map[string]any{"model": "vl", "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64," + forgedPNG}}}}}},
		},
		{
			"responses_object_tool_output_image",
			"/v1/responses",
			map[string]any{"model": "vl", "input": []map[string]any{{"type": "function_call_output", "call_id": "c1", "output": map[string]any{"type": "input_image", "image_url": "data:image/png;base64," + validPNG}}}},
		},
		{
			"responses_forged_jpeg_magic_bytes",
			"/v1/responses",
			map[string]any{"model": "vl", "input": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "input_image", "image_url": "data:image/jpeg;base64," + validPNG}}}}},
		},
		{
			"anthropic_system_document_block",
			"/v1/messages",
			map[string]any{"model": "vl", "max_tokens": 64, "system": []map[string]any{{"type": "document", "source": map[string]any{"type": "base64", "media_type": "application/pdf", "data": "JVBERi0="}}}, "messages": []map[string]any{{"role": "user", "content": "hi"}}},
		},
		{
			"anthropic_forged_png_magic_bytes",
			"/v1/messages",
			map[string]any{"model": "vl", "max_tokens": 64, "messages": []map[string]any{{"role": "user", "content": []map[string]any{{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": forgedPNG}}}}}},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if code := post(tc.path, tc.body); code != http.StatusBadRequest {
				t.Fatalf("%s expected 400, got %d", tc.name, code)
			}
		})
	}
}

// TestR2N_R2O_R2P_PreemptedPortError160ByteModelAndStrictKeyFormat covers P2 N, O, P.
func TestR2N_R2O_R2P_PreemptedPortError160ByteModelAndStrictKeyFormat(t *testing.T) {
	// P2-P: strict canonical 43-char base64url key validation.
	goodKey, err := GenerateAPIKey()
	if err != nil {
		t.Fatalf("GenerateAPIKey: %v", err)
	}
	if err := ValidateAPIKeyFormat(goodKey); err != nil {
		t.Fatalf("valid key rejected: %v", err)
	}
	// Inject embedded newline into valid key (Go base64 ignores \r/\n unless checked!).
	withNewline := goodKey[:12] + "\n" + goodKey[12:]
	if err := ValidateAPIKeyFormat(withNewline); err == nil {
		t.Fatalf("expected key with embedded newline to be rejected")
	}
	// Flip non-canonical trailing padding bits on the 43rd base64url character.
	// In 32 bytes (256 bits) -> 43 base64 chars (258 bits), the last 2 bits MUST be 0.
	raw32 := make([]byte, 32)
	canon := base64.RawURLEncoding.EncodeToString(raw32) // ends in 'A' (000000)
	nonCanon := KeyPrefix + canon[:42] + "B"             // ends in 'B' (000001 -> non-zero unused bit!)
	if err := ValidateAPIKeyFormat(nonCanon); err == nil {
		t.Fatalf("expected non-canonical trailing-bit key %q to be rejected", nonCanon)
	}

	// P2-O: 160-byte model ID allowed, 161-byte rejected.
	id160 := strings.Repeat("m", 160)
	id161 := strings.Repeat("m", 161)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"`+id160+`","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer upstream.Close()

	svc, baseURL, key := startGatewayForTest(t, Options{
		Catalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:             id160,
				Name:           "Long 160",
				PiModel:        "localmodels-lib-long/" + id160,
				State:          "loaded",
				BaseURL:        upstream.URL + "/v1",
				ServedModel:    id160,
				MaxConcurrency: 2,
				Installed:      true,
			}},
		},
	})
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{id160: true},
	}); err != nil {
		t.Fatalf("expected 160-byte model_exposure key to succeed, got %v", err)
	}
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{
		ModelExposure: map[string]bool{id161: true},
	}); err == nil {
		t.Fatalf("expected 161-byte model_exposure key to fail")
	}
	req160, _ := http.NewRequest(http.MethodGet, baseURL+"/v1/models/"+id160, nil)
	req160.Header.Set("Authorization", "Bearer "+key)
	resp160, err := http.DefaultClient.Do(req160)
	if err != nil || resp160.StatusCode != http.StatusOK {
		t.Fatalf("expected 160-byte GET /v1/models/{id} to succeed, err=%v resp=%v", err, resp160)
	}
	_ = resp160.Body.Close()

	// P2-N: port save preempted by Stop during drain returns ErrCodeTransitionCanceled!
	inFlight := make(chan struct{}, 1)
	releaseHold := make(chan struct{})
	holdUp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		inFlight <- struct{}{}
		<-releaseHold
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","object":"chat.completion","model":"m","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer holdUp.Close()

	svcN, baseURLN, keyN := startGatewayForTest(t, Options{
		Catalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:             "m",
				Name:           "M",
				PiModel:        "localmodels-lib-m/m",
				State:          "loaded",
				BaseURL:        holdUp.URL + "/v1",
				ServedModel:    "m",
				MaxConcurrency: 2,
				Installed:      true,
			}},
		},
	})
	go func() {
		req, _ := http.NewRequest(http.MethodPost, baseURLN+"/v1/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"hold"}]}`))
		req.Header.Set("Authorization", "Bearer "+keyN)
		resp, err := http.DefaultClient.Do(req)
		if err == nil && resp != nil {
			_ = resp.Body.Close()
		}
	}()
	<-inFlight

	nextPort := freeLoopbackPort(t)
	rebindErrCh := make(chan error, 1)
	go func() {
		_, uErr := svcN.UpdateConfig(context.Background(), ConfigPatch{Port: &nextPort})
		rebindErrCh <- uErr
	}()
	time.Sleep(40 * time.Millisecond)
	if _, err := svcN.Stop(context.Background()); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	close(releaseHold)
	if uErr := <-rebindErrCh; !isGatewayErrCode(uErr, ErrCodeTransitionCanceled) {
		t.Fatalf("expected %s when port rebind preempted by Stop, got %v", ErrCodeTransitionCanceled, uErr)
	}
}
