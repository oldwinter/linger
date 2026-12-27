package unifiedgateway

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestR4_P0A_PathCaseDriftAndLoadedEmptyServedModelRejected covers P0-A:
//  1. Changing BaseURL path case (/v1 -> /V1) during AcquireLease is detected as
//     endpoint drift and rejected fail-closed with zero upstream hits and zero
//     leaked leases across all three protocols.
//  2. An already-loaded catalog row with empty ServedModel is rejected before
//     AcquireLease can backfill it, and an idle row whose cold load produces an
//     empty ServedModel is likewise rejected fail-closed.
func TestR4_P0A_PathCaseDriftAndLoadedEmptyServedModelRejected(t *testing.T) {
	protocols := []struct {
		name string
		path string
		body string
	}{
		{"chat", "/v1/chat/completions", `{"model":"qwen","messages":[{"role":"user","content":"hi"}]}`},
		{"responses", "/v1/responses", `{"model":"qwen","input":"hi"}`},
		{"messages", "/v1/messages", `{"model":"qwen","max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`},
	}

	t.Run("path_case_v1_to_V1_drift_during_acquire_lease", func(t *testing.T) {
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
					models: []ModelInfo{{
						ID:             "qwen",
						Name:           "Qwen",
						PiModel:        "localmodels-lib-qwen/qwen",
						State:          "loaded",
						BaseURL:        up.URL + "/v1",
						ServedModel:    "qwen-served",
						Installed:      true,
						MaxConcurrency: 1,
					}},
					onAcquireLease: func(_ string, c *hookCatalog) {
						c.mu.Lock()
						defer c.mu.Unlock()
						c.models[0].BaseURL = up.URL + "/V1"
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

				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("request failed: %v", err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("%s expected 503 on /v1 -> /V1 path-case drift, got %d", proto.name, resp.StatusCode)
				}
				if upstreamHits.Load() != 0 {
					t.Fatalf("%s sent %d upstream requests despite /v1 -> /V1 drift", proto.name, upstreamHits.Load())
				}
				if cat.activeLeases.Load() != 0 {
					t.Fatalf("%s leaked %d active leases", proto.name, cat.activeLeases.Load())
				}
			})
		}
	})

	t.Run("loaded_row_empty_served_model_rejected_before_lease_backfill", func(t *testing.T) {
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
				var leaseCalled atomic.Int32
				cat := &hookCatalog{
					models: []ModelInfo{{
						ID:             "qwen",
						Name:           "Qwen",
						PiModel:        "localmodels-lib-qwen/qwen",
						State:          "loaded",
						BaseURL:        up.URL + "/v1",
						ServedModel:    "",
						Installed:      true,
						MaxConcurrency: 1,
					}},
					onAcquireLease: func(_ string, c *hookCatalog) {
						leaseCalled.Add(1)
						c.mu.Lock()
						defer c.mu.Unlock()
						// Attempt to backfill ServedModel during AcquireLease.
						c.models[0].ServedModel = "late-backfill"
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

				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body))
				req.Header.Set("Authorization", "Bearer "+key)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("request failed: %v", err)
				}
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("%s expected 503 when loaded row lacks ServedModel, got %d", proto.name, resp.StatusCode)
				}
				if leaseCalled.Load() != 0 {
					t.Fatalf("%s should reject incomplete loaded row before calling AcquireLease, called=%d", proto.name, leaseCalled.Load())
				}
				if upstreamHits.Load() != 0 {
					t.Fatalf("%s leaked %d upstream hits", proto.name, upstreamHits.Load())
				}
				if cat.activeLeases.Load() != 0 {
					t.Fatalf("%s leaked %d leases", proto.name, cat.activeLeases.Load())
				}
			})
		}
	})
}

// TestR4_P0C_SSEPerFrameStrictValidationRejectsHollowAndMessageShell covers P0-C:
//  1. SSE frame with {"choices":[{"message":{},"finish_reason":"stop"}]} fails across all 3 protocols.
//  2. SSE frame {"choices":[{}]} followed by a valid stop frame fails immediately on frame 1 across all 3 protocols.
//  3. Bare {"choices":[{"delta":{},"finish_reason":"stop"}]} without prior/current delta fails across all 3 protocols.
//  4. Valid {"choices":[{"delta":{"role":"assistant","content":""},"finish_reason":"stop"}]} + usage + [DONE] succeeds.
func TestR4_P0C_SSEPerFrameStrictValidationRejectsHollowAndMessageShell(t *testing.T) {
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

	protocols := []struct {
		name string
		path string
		body string
	}{
		{"chat", "/v1/chat/completions", `{"model":"qwen","stream":true,"messages":[{"role":"user","content":"hi"}]}`},
		{"responses", "/v1/responses", `{"model":"qwen","stream":true,"input":"hi"}`},
		{"messages", "/v1/messages", `{"model":"qwen","stream":true,"max_tokens":32,"messages":[{"role":"user","content":"hi"}]}`},
	}

	cases := []struct {
		name        string
		script      string
		wantSuccess bool
	}{
		{
			name:        "message_empty_shell_with_finish_stop",
			script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"message\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
			wantSuccess: false,
		},
		{
			name:        "hollow_choice_before_valid_stop_frame",
			script:      "data: {\"id\":\"c\",\"choices\":[{}]}\n\ndata: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"hi\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
			wantSuccess: false,
		},
		{
			name:        "bare_finish_stop_without_any_delta",
			script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
			wantSuccess: false,
		},
		{
			name:        "valid_empty_string_content_with_stop_and_trailing_usage",
			script:      "data: {\"id\":\"c\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"\"},\"finish_reason\":\"stop\"}]}\n\ndata: {\"id\":\"c\",\"choices\":[],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":0}}\n\ndata: [DONE]\n\n",
			wantSuccess: true,
		},
	}

	for _, tc := range cases {
		sseScript.Store(tc.script)
		for _, proto := range protocols {
			t.Run(tc.name+"/"+proto.name, func(t *testing.T) {
				req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d%s", st.BoundPort, proto.path), strings.NewReader(proto.body))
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
				last := m.Recent[len(m.Recent)-1]
				if tc.wantSuccess {
					if last.State != "complete" || last.Status != http.StatusOK {
						t.Fatalf("%s/%s expected complete/200, got state=%s status=%d out=%s", tc.name, proto.name, last.State, last.Status, out)
					}
					return
				}
				if last.State == "complete" {
					t.Fatalf("%s/%s erroneously marked complete; out=%s", tc.name, proto.name, out)
				}
				switch proto.name {
				case "chat":
					if strings.Contains(out, "[DONE]") || !strings.Contains(out, `"error"`) {
						t.Fatalf("%s/chat expected error frame without [DONE], got %s", tc.name, out)
					}
				case "responses":
					if strings.Contains(out, "response.completed") || !strings.Contains(out, "response.failed") {
						t.Fatalf("%s/responses expected response.failed without response.completed, got %s", tc.name, out)
					}
				case "messages":
					if strings.Contains(out, "message_stop") || !strings.Contains(out, "event: error") {
						t.Fatalf("%s/messages expected event: error without message_stop, got %s", tc.name, out)
					}
				}
			})
		}
	}
}

// TestR4_P1E_RollbackPersistenceFailureNeverSwallowed covers P1-E:
// When Close() preempts Start(), UpdateConfig(), or RotateAPIKeyWithVersion()
// during disk persistence and the rollback write fails, the rollback error is
// NEVER swallowed: LastErrorCode is set to GATEWAY_PERSIST_FAILED and the
// returned error carries GATEWAY_PERSIST_FAILED.
func TestR4_P1E_RollbackPersistenceFailureNeverSwallowed(t *testing.T) {
	t.Run("start_preempted_by_close_with_failed_rollback_write", func(t *testing.T) {
		svc, err := NewService(Options{
			StateDirectory:     t.TempDir(),
			LANRefreshInterval: -1,
			AirgapEnabled:      func() bool { return false },
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}
		_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{Port: intPtr(freePort(t))})

		inFirstSave := make(chan struct{}, 1)
		releaseFirstSave := make(chan struct{})
		var calls atomic.Int32
		svc.saveConfigFn = func(dir string, cfg Config) error {
			n := calls.Add(1)
			if n == 1 {
				select {
				case inFirstSave <- struct{}{}:
				default:
				}
				<-releaseFirstSave
				return saveConfig(dir, cfg)
			}
			return errors.New("simulated EIO on rollback saveConfig")
		}

		startErrCh := make(chan error, 1)
		go func() {
			_, sErr := svc.Start()
			startErrCh <- sErr
		}()
		<-inFirstSave

		closeDone := make(chan struct{})
		go func() {
			svc.Close(context.Background())
			close(closeDone)
		}()
		time.Sleep(20 * time.Millisecond)
		close(releaseFirstSave)

		startErr := <-startErrCh
		<-closeDone
		var gErr *GatewayError
		if !errors.As(startErr, &gErr) || gErr.Code != ErrCodePersistFailed {
			t.Fatalf("expected GATEWAY_PERSIST_FAILED when Start rollback fails, got %v", startErr)
		}
		if st := svc.Status(context.Background()); st.LastErrorCode != ErrCodePersistFailed {
			t.Fatalf("expected LastErrorCode=%s, got %q", ErrCodePersistFailed, st.LastErrorCode)
		}
	})

	t.Run("rotate_key_preempted_by_close_with_failed_rollback_write", func(t *testing.T) {
		svc, err := NewService(Options{
			StateDirectory:     t.TempDir(),
			LANRefreshInterval: -1,
			AirgapEnabled:      func() bool { return false },
		})
		if err != nil {
			t.Fatalf("NewService: %v", err)
		}

		inFirstSave := make(chan struct{}, 1)
		releaseFirstSave := make(chan struct{})
		var calls atomic.Int32
		svc.saveSecretFn = func(dir string, sec Secret) error {
			n := calls.Add(1)
			if n == 1 {
				select {
				case inFirstSave <- struct{}{}:
				default:
				}
				<-releaseFirstSave
				return saveSecret(dir, sec)
			}
			return errors.New("simulated EIO on rollback saveSecret")
		}

		rotErrCh := make(chan error, 1)
		go func() {
			_, _, _, rErr := svc.RotateAPIKeyWithVersion()
			rotErrCh <- rErr
		}()
		<-inFirstSave

		closeDone := make(chan struct{})
		go func() {
			svc.Close(context.Background())
			close(closeDone)
		}()
		time.Sleep(20 * time.Millisecond)
		close(releaseFirstSave)

		rotErr := <-rotErrCh
		<-closeDone
		var gErr *GatewayError
		if !errors.As(rotErr, &gErr) || gErr.Code != ErrCodePersistFailed {
			t.Fatalf("expected GATEWAY_PERSIST_FAILED when RotateAPIKey rollback fails, got %v", rotErr)
		}
		if st := svc.Status(context.Background()); st.LastErrorCode != ErrCodePersistFailed {
			t.Fatalf("expected LastErrorCode=%s, got %q", ErrCodePersistFailed, st.LastErrorCode)
		}
	})
}

// TestR4_P1F_PeriodicReconcileRevokesLANWhenSecretDeletedWithUnchangedIPs covers P1-F:
// Even when the discovered LAN IP set never changes, deleting the on-disk secret
// file causes the periodic LAN refresh ticker to immediately revoke LAN, close
// the LAN listener, set LANEffective=false, and record GATEWAY_LAN_AUTH_REQUIRED
// while leaving 127.0.0.1 loopback operational.
func TestR4_P1F_PeriodicReconcileRevokesLANWhenSecretDeletedWithUnchangedIPs(t *testing.T) {
	stateDir := t.TempDir()
	var lanPort atomic.Int32
	listenFn := func(network, addr string) (net.Listener, error) {
		if strings.HasPrefix(addr, "192.168.90.10:") {
			ln, err := net.Listen("tcp4", "127.0.0.1:0")
			if err == nil {
				lanPort.Store(int32(ln.Addr().(*net.TCPAddr).Port))
			}
			return ln, err
		}
		return net.Listen(network, addr)
	}

	svc, err := NewService(Options{
		StateDirectory:     stateDir,
		DiscoverLANIPs:     func() []string { return []string{"192.168.90.10"} },
		Listen:             listenFn,
		LANRefreshInterval: 20 * time.Millisecond,
		AirgapEnabled:      func() bool { return false },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	defer svc.Close(context.Background())

	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{
		Port:       intPtr(freePort(t)),
		LANEnabled: boolPtr(true),
	})
	st, err := svc.Start()
	if err != nil || !st.LANEffective {
		t.Fatalf("expected active LAN on start, st=%+v err=%v", st, err)
	}
	key, _ := svc.SecretAPIKey()

	// Delete secret file on disk WITHOUT changing the NIC IP list.
	if err := os.Remove(filepath.Join(stateDir, SecretFileName)); err != nil {
		t.Fatalf("remove secret: %v", err)
	}

	// Wait for the periodic refresh ticker to revoke LAN AND publish the error code.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		snap := svc.Status(context.Background())
		if !snap.LANEffective && snap.LastErrorCode == ErrCodeAuthRequiredForLAN {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	after := svc.Status(context.Background())
	if after.LANEffective {
		t.Fatalf("periodic LAN refresh failed to revoke LAN after secret deletion with unchanged IPs")
	}
	if after.LastErrorCode != ErrCodeAuthRequiredForLAN {
		t.Fatalf("expected LastErrorCode=%s, got %q", ErrCodeAuthRequiredForLAN, after.LastErrorCode)
	}
	if conn, dialErr := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", lanPort.Load()), 200*time.Millisecond); dialErr == nil {
		_ = conn.Close()
		t.Fatalf("LAN listener port %d remained open after periodic secret revocation", lanPort.Load())
	}

	// Loopback remains healthy.
	req, _ := http.NewRequest(http.MethodGet, fmt.Sprintf("http://127.0.0.1:%d/v1/models", after.BoundPort), nil)
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("loopback should stay operational after LAN revocation, err=%v resp=%v", err, resp)
	}
	_ = resp.Body.Close()
}

// TestR4_P1L_ResponsesRejectsNullItemsInInputArray covers P1-L:
// `input: [null]` and `input: [valid, null]` must return 400 and never call upstream.
func TestR4_P1L_ResponsesRejectsNullItemsInInputArray(t *testing.T) {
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

	for _, body := range []string{
		`{"model":"qwen","input":[null]}`,
		`{"model":"qwen","input":[{"role":"user","content":"hi"},null]}`,
		`{"model":"qwen","input":[123]}`,
	} {
		upstreamHits.Store(0)
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/responses", st.BoundPort), strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("body=%s expected 400, got %d", body, resp.StatusCode)
		}
		if upstreamHits.Load() != 0 {
			t.Fatalf("body=%s forwarded request to upstream!", body)
		}
	}
}

// TestR4_P2H_PartialLANBindFailurePreservesBindError covers P2-H:
// When an existing NIC stays bound while a newly added NIC fails to bind during
// ReconcileLANListeners, LastErrorCode MUST retain the bind failure and only
// clear once all desired LAN IPs bind cleanly.
func TestR4_P2H_PartialLANBindFailurePreservesBindError(t *testing.T) {
	var ipsMu sync.Mutex
	ips := []string{"192.168.91.10"}
	var failSecond atomic.Bool
	failSecond.Store(true)

	listenFn := func(network, addr string) (net.Listener, error) {
		if strings.HasPrefix(addr, "192.168.91.10:") {
			return net.Listen("tcp4", "127.0.0.1:0")
		}
		if strings.HasPrefix(addr, "192.168.91.11:") {
			if failSecond.Load() {
				return nil, errors.New("simulated EACCES on second NIC")
			}
			return net.Listen("tcp4", "127.0.0.1:0")
		}
		return net.Listen(network, addr)
	}

	svc, err := NewService(Options{
		StateDirectory: t.TempDir(),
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

	_, _ = svc.UpdateConfig(context.Background(), ConfigPatch{
		Port:       intPtr(freePort(t)),
		LANEnabled: boolPtr(true),
	})
	if _, err := svc.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}

	// Add second NIC whose bind fails -> partial success MUST keep GATEWAY_BIND_FAILED!
	ipsMu.Lock()
	ips = []string{"192.168.91.10", "192.168.91.11"}
	ipsMu.Unlock()
	svc.ReconcileLANListeners()

	partial := svc.Status(context.Background())
	if !partial.LANEffective || len(partial.LANAddresses) != 1 || partial.LANAddresses[0] != "192.168.91.10" {
		t.Fatalf("expected kept .10 LAN listener active, got %+v", partial)
	}
	if partial.LastErrorCode != "GATEWAY_BIND_FAILED" {
		t.Fatalf("expected LastErrorCode=GATEWAY_BIND_FAILED preserved on partial bind failure, got %q", partial.LastErrorCode)
	}

	// Now allow second NIC to bind cleanly -> full success clears LastErrorCode!
	failSecond.Store(false)
	svc.ReconcileLANListeners()

	recovered := svc.Status(context.Background())
	if !recovered.LANEffective || len(recovered.LANAddresses) != 2 {
		t.Fatalf("expected both LAN listeners bound after recovery, got %+v", recovered)
	}
	if recovered.LastErrorCode != "" || recovered.LastError != "" {
		t.Fatalf("expected LastError cleared on complete LAN bind success, got code=%q err=%q", recovered.LastErrorCode, recovered.LastError)
	}
}

// TestR4_P2O_WhitespacePadded161ByteModelIDFiltered covers P2-O:
// A catalog row with a 160-byte ID plus trailing whitespace (161 bytes raw)
// MUST be excluded from Models(), Status().ModelCount, GET /v1/models, and
// alias resolution so emitted IDs never exceed maxModelIDBytes.
func TestR4_P2O_WhitespacePadded161ByteModelIDFiltered(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"c","choices":[{"index":0,"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}`)
	}))
	defer up.Close()

	paddedID := strings.Repeat("m", maxModelIDBytes) + " "
	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:             paddedID,
				Name:           "Padded Oversized",
				PiModel:        "padded-pi-alias",
				State:          "loaded",
				BaseURL:        up.URL + "/v1",
				ServedModel:    "padded-served-alias",
				Installed:      true,
				MaxConcurrency: 1,
			},
			{
				ID:             "clean-model",
				Name:           "Clean Model",
				PiModel:        "clean-pi",
				State:          "loaded",
				BaseURL:        up.URL + "/v1",
				ServedModel:    "clean-served",
				Installed:      true,
				MaxConcurrency: 1,
			},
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
	if st.ModelCount != 1 {
		t.Fatalf("expected ModelCount=1 filtering 161-byte padded ID, got %d", st.ModelCount)
	}
	if entries := svc.Models(context.Background()); len(entries) != 1 || entries[0].ID != "clean-model" {
		t.Fatalf("expected Models() to exclude padded 161-byte ID, got %+v", entries)
	}

	key, _ := svc.SecretAPIKey()
	for _, selector := range []string{"padded-served-alias", "padded-pi-alias", strings.TrimSpace(paddedID)} {
		req, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/v1/chat/completions", st.BoundPort), strings.NewReader(fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hi"}]}`, selector)))
		req.Header.Set("Authorization", "Bearer "+key)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("selector %q request: %v", selector, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("selector %q for padded 161-byte ID expected 404, got %d", selector, resp.StatusCode)
		}
	}
}
