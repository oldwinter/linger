package unifiedgateway

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type testMeshRoundTripperFunc func(*http.Request) (*http.Response, error)

func (fn testMeshRoundTripperFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return fn(r)
}

// newSyntheticLANPeerClient maps synthetic RFC1918 peer host:port addresses to
// local httptest.Server sockets purely in test transport space, keeping
// production ValidateOffloadEndpointURL and default dialers 100% fail-closed
// against loopback.
func newSyntheticLANPeerClient(routes map[string]string) *http.Client {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	tr := &http.Transport{
		Proxy: nil,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			target, ok := routes[addr]
			if !ok {
				return nil, computemesh.ErrDisallowedOffloadEndpoint
			}
			return dialer.DialContext(ctx, network, target)
		},
	}
	return &http.Client{Transport: tr}
}

// newSyntheticLANPeerHostRewritingClient routes synthetic RFC1918 peer
// addresses to local unifiedgateway instances while rewriting Host so the
// target gateway's strict Host-header anti-DNS-rebinding check accepts the
// loopback test listener.
func newSyntheticLANPeerHostRewritingClient(routes map[string]string) *http.Client {
	base := &http.Transport{Proxy: nil}
	return &http.Client{
		Transport: testMeshRoundTripperFunc(func(req *http.Request) (*http.Response, error) {
			target, ok := routes[req.URL.Host]
			if !ok {
				return nil, computemesh.ErrDisallowedOffloadEndpoint
			}
			clone := req.Clone(req.Context())
			uCopy := *req.URL
			uCopy.Host = target
			clone.URL = &uCopy
			clone.Host = target
			return base.RoundTrip(clone)
		}),
	}
}

func hostPortFromTestURL(t *testing.T, rawURL string) string {
	t.Helper()
	u, err := url.Parse(rawURL)
	if err != nil || u.Host == "" {
		t.Fatalf("url.Parse(%q): err=%v", rawURL, err)
	}
	return u.Host
}

func healthyMeshPeerTelemetry(freeGiB, totalGiB uint64) wire.SystemTelemetrySnapshot {
	total := totalGiB << 30
	free := freeGiB << 30
	return wire.SystemTelemetrySnapshot{
		Hardware: wire.SystemTelemetryHardware{
			Architecture: "uma",
			Memory: wire.SystemTelemetryMemory{
				TotalBytes:          total,
				UsedBytes:           total - free,
				FreeHeadroomBytes:   free,
				SystemRamTotalBytes: total,
				MemoryPressure:      "normal",
			},
			Thermal: wire.SystemTelemetryThermal{State: "nominal"},
		},
	}
}

func startGatewayForOffloadTest(
	t *testing.T,
	cat ModelCatalog,
	meshRouter MeshOffloadRouter,
	extra func(*Options),
) (*Service, string, string) {
	t.Helper()
	opts := Options{
		StateDirectory:      t.TempDir(),
		Catalog:             cat,
		MeshOffload:         meshRouter,
		AirgapEnabled:       func() bool { return false },
		DiscoverLANIPs:      func() []string { return nil },
		LANRefreshInterval:  -1,
		UpstreamIdleTimeout: 5 * time.Second,
		MeshHeaderTimeout:   2 * time.Second,
	}
	if extra != nil {
		extra(&opts)
	}
	svc, err := NewService(opts)
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	t.Cleanup(func() { svc.Close(context.Background()) })

	port := freeLoopbackPort(t)
	if _, err := svc.UpdateConfig(context.Background(), ConfigPatch{Port: &port}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	st, err := svc.Start()
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	apiKey, _ := svc.SecretAPIKey()
	return svc, st.BaseURL, apiKey
}

func TestUnifiedGateway_ExclusiveLeaseAndGameModeOffloadToLANPeer_JSONAndSSE(t *testing.T) {
	t.Parallel()

	const peerScopedToken = "sk-lx-scoped-mesh-peer-token-987654321"
	var (
		peerHits        atomic.Int64
		sawLocalKeyLeak atomic.Bool
		sawMissingHop   atomic.Bool
		sawWrongToken   atomic.Bool
	)

	var localGatewayKey atomic.Value
	localGatewayKey.Store("unset")

	mockPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peerHits.Add(1)
		authHdr := r.Header.Get("Authorization")
		if lk, _ := localGatewayKey.Load().(string); lk != "" && strings.Contains(authHdr, lk) {
			sawLocalKeyLeak.Store(true)
		}
		if authHdr != "Bearer "+peerScopedToken {
			sawWrongToken.Store(true)
			http.Error(w, `{"error":{"message":"unauthorized peer"}}`, http.StatusUnauthorized)
			return
		}
		if r.Header.Get(computemesh.HeaderMeshOffloadHop) != "1" {
			sawMissingHop.Store(true)
			http.Error(w, `{"error":{"message":"missing offload hop"}}`, http.StatusBadRequest)
			return
		}
		if r.Header.Get("x-api-key") != "" || r.Header.Get("Cookie") != "" {
			sawLocalKeyLeak.Store(true)
		}

		raw, _ := io.ReadAll(r.Body)
		var reqDoc map[string]any
		_ = json.Unmarshal(raw, &reqDoc)

		if strings.HasSuffix(r.URL.Path, "/embeddings") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"object":"list","model":"bge-m3","data":[{"object":"embedding","index":0,"embedding":[0.125,0.875]}],"usage":{"prompt_tokens":4,"total_tokens":4}}`)
			return
		}

		stream, _ := reqDoc["stream"].(bool)
		if !stream {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"chatcmpl-peer-1","object":"chat.completion","created":1700000000,"model":"Qwen/Qwen3-8B-MLX","choices":[{"index":0,"message":{"role":"assistant","content":"offloaded-peer-json-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":4,"total_tokens":11}}`)
			return
		}

		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		fl, _ := w.(http.Flusher)
		_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-peer-sse\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"Qwen/Qwen3-8B-MLX\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"offloaded-\"},\"finish_reason\":null}]}\n\n")
		if fl != nil {
			fl.Flush()
		}
		_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-peer-sse\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"Qwen/Qwen3-8B-MLX\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"sse-ok\"},\"finish_reason\":null}]}\n\n")
		_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-peer-sse\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"Qwen/Qwen3-8B-MLX\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":6,\"completion_tokens\":3,\"total_tokens\":9}}\n\n")
		_, _ = io.WriteString(w, "data: [DONE]\n\n")
		if fl != nil {
			fl.Flush()
		}
	}))
	t.Cleanup(mockPeer.Close)

	const peerHostPort = "192.168.199.10:23333"
	peerClient := newSyntheticLANPeerClient(map[string]string{
		peerHostPort: mockPeer.Listener.Addr().String(),
	})

	meshRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	if err := meshRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-mac-studio",
		DisplayName:     "Mac Studio Peer",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + peerHostPort + "/v1",
		RTTMs:           2.4,
		LoadedModels:    []string{"Qwen/Qwen3-8B-MLX", "bge-m3"},
		Telemetry:       healthyMeshPeerTelemetry(80, 128),
	}); err != nil {
		t.Fatalf("UpsertPeer: %v", err)
	}
	meshRouter.SetPeerAuthToken("peer-mac-studio", peerScopedToken)

	arbErr := fmt.Errorf("exclusive video workload active: %w", &stubArbiterError{
		code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
		retryable: true,
		msg:       "wan2.1-t2v-14b holds 18253611008 bytes on /Users/secret/models",
	})
	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "idle",
				Engine:       "omlx",
				ServedModel:  "Qwen/Qwen3-8B-MLX",
				Installed:    true,
			},
			{
				ID:           "bge-m3",
				Name:         "BGE M3",
				Kind:         ModelKindEmbedding,
				Capabilities: []string{CapabilityEmbedding},
				PiModel:      "omlx-embed:bge-m3",
				State:        "idle",
				Engine:       "omlx",
				ServedModel:  "bge-m3",
				Installed:    true,
			},
		},
		loadErr: arbErr,
	}

	svc, baseURL, apiKey := startGatewayForOffloadTest(t, cat, nil, func(o *Options) {
		o.MeshHTTPClient = peerClient
	})
	localGatewayKey.Store(apiKey)
	// Wire via runtime setter to verify zero-overlap optional setter wiring.
	svc.SetMeshOffloadRouter(meshRouter)

	endpoints := []struct {
		name       string
		path       string
		body       string
		wantSubstr string
	}{
		{
			name:       "chat_json",
			path:       "/chat/completions",
			body:       `{"model":"qwen3-8b","stream":false,"messages":[{"role":"user","content":"ping"}]}`,
			wantSubstr: "offloaded-peer-json-ok",
		},
		{
			name:       "chat_sse",
			path:       "/chat/completions",
			body:       `{"model":"qwen3-8b","stream":true,"messages":[{"role":"user","content":"ping"}]}`,
			wantSubstr: "sse-ok",
		},
		{
			name:       "responses_json",
			path:       "/responses",
			body:       `{"model":"qwen3-8b","stream":false,"input":"ping"}`,
			wantSubstr: "offloaded-peer-json-ok",
		},
		{
			name:       "responses_sse",
			path:       "/responses",
			body:       `{"model":"qwen3-8b","stream":true,"input":"ping"}`,
			wantSubstr: "offloaded-",
		},
		{
			name:       "anthropic_json",
			path:       "/messages",
			body:       `{"model":"qwen3-8b","max_tokens":64,"stream":false,"messages":[{"role":"user","content":"ping"}]}`,
			wantSubstr: "offloaded-peer-json-ok",
		},
		{
			name:       "anthropic_sse",
			path:       "/messages",
			body:       `{"model":"qwen3-8b","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"ping"}]}`,
			wantSubstr: "sse-ok",
		},
		{
			name:       "embeddings_json",
			path:       "/embeddings",
			body:       `{"model":"bge-m3","input":"hello mesh"}`,
			wantSubstr: "0.875",
		},
	}

	for _, ep := range endpoints {
		t.Run(ep.name, func(t *testing.T) {
			req, _ := http.NewRequest(http.MethodPost, baseURL+ep.path, strings.NewReader(ep.body))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("x-api-key", apiKey)
			req.Header.Set("Cookie", "session=local-only-secret")
			req.Header.Set("Content-Type", "application/json")

			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("POST %s: %v", ep.path, err)
			}
			raw, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				t.Fatalf("read %s body: %v", ep.path, readErr)
			}
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("%s status = %d, want 200; body=%s", ep.name, resp.StatusCode, string(raw))
			}
			if gotRoute := resp.Header.Get(computemesh.HeaderComputeRoute); gotRoute != computemesh.ComputeRouteMeshPeer {
				t.Fatalf("%s %s = %q, want %q", ep.name, computemesh.HeaderComputeRoute, gotRoute, computemesh.ComputeRouteMeshPeer)
			}
			if !strings.Contains(string(raw), ep.wantSubstr) {
				t.Fatalf("%s missing expected %q in body: %s", ep.name, ep.wantSubstr, string(raw))
			}
			if strings.Contains(string(raw), peerScopedToken) {
				t.Fatalf("%s leaked peer auth token in response", ep.name)
			}
		})
	}

	if sawLocalKeyLeak.Load() {
		t.Fatal("local gateway credentials or cookies leaked to remote LAN peer")
	}
	if sawWrongToken.Load() || sawMissingHop.Load() {
		t.Fatalf("peer header invariant failed: wrongToken=%t missingHop=%t", sawWrongToken.Load(), sawMissingHop.Load())
	}
	if peerHits.Load() != int64(len(endpoints)) {
		t.Fatalf("peerHits = %d, want %d", peerHits.Load(), len(endpoints))
	}

	// Also verify active GameModeYieldController (YieldStateYielding) triggers peer offload
	// even when the local model is already loaded without a catalog load error!
	now := time.Date(2026, 12, 30, 3, 30, 0, 0, time.UTC)
	gm := computemesh.NewGameModeYieldController(computemesh.GameModeConfig{
		Enabled:           true,
		EnterHoldDuration: time.Millisecond,
		Now:               func() time.Time { return now },
	})
	gpuPct := 92.0
	_ = gm.Evaluate(healthyMeshPeerTelemetry(2, 24), computemesh.ForegroundContext{
		ProcessName:        "Cyberpunk2077",
		IsFullscreen:       true,
		ExternalGPUUtilPct: &gpuPct,
	})
	now = now.Add(10 * time.Millisecond)
	_ = gm.Evaluate(healthyMeshPeerTelemetry(2, 24), computemesh.ForegroundContext{
		ProcessName:        "Cyberpunk2077",
		IsFullscreen:       true,
		ExternalGPUUtilPct: &gpuPct,
	})
	if gm.Status().State != computemesh.YieldStateYielding {
		t.Fatalf("GameMode state = %s, want yielding", gm.Status().State)
	}

	var localHits atomic.Int64
	localBackend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		localHits.Add(1)
		http.Error(w, "should not hit local engine while Game-Mode is yielding", http.StatusInternalServerError)
	}))
	t.Cleanup(localBackend.Close)

	loadedCat := &fakeCatalog{
		models: []ModelInfo{{
			ID:           "qwen3-8b",
			Name:         "Qwen 3 8B",
			Kind:         ModelKindLLM,
			Capabilities: []string{CapabilityChat},
			PiModel:      "localmodels-omlx/qwen3-8b",
			State:        "loaded",
			BaseURL:      localBackend.URL,
			ServedModel:  "Qwen/Qwen3-8B-MLX",
			Installed:    true,
		}},
	}
	svcGM, gmURL, gmKey := startGatewayForOffloadTest(t, loadedCat, meshRouter, func(o *Options) {
		o.GameMode = gm
		o.MeshHTTPClient = peerClient
	})
	_ = svcGM
	localGatewayKey.Store(gmKey)

	gmReq, _ := http.NewRequest(http.MethodPost, gmURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"game mode test"}]}`))
	gmReq.Header.Set("Authorization", "Bearer "+gmKey)
	gmReq.Header.Set("Content-Type", "application/json")
	gmResp, err := http.DefaultClient.Do(gmReq)
	if err != nil {
		t.Fatalf("GameMode POST: %v", err)
	}
	gmRaw, _ := io.ReadAll(gmResp.Body)
	_ = gmResp.Body.Close()
	if gmResp.StatusCode != http.StatusOK || gmResp.Header.Get(computemesh.HeaderComputeRoute) != computemesh.ComputeRouteMeshPeer {
		t.Fatalf("GameMode offload failed: status=%d route=%q body=%s", gmResp.StatusCode, gmResp.Header.Get(computemesh.HeaderComputeRoute), string(gmRaw))
	}
	if localHits.Load() != 0 {
		t.Fatalf("expected 0 local engine hits during Game-Mode yield, got %d", localHits.Load())
	}
}

func TestUnifiedGateway_HopLoopPrevention_PeerAToPeerBCycleFailsClosed503(t *testing.T) {
	t.Parallel()

	arbErr := multimodal.ErrMemoryArbiterExclusiveLeaseActive
	makeContendedCatalog := func() *fakeCatalog {
		return &fakeCatalog{
			models: []ModelInfo{{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "idle",
				ServedModel:  "qwen3-8b",
				Installed:    true,
			}},
			loadErr: arbErr,
		}
	}

	routerA := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	routerB := computemesh.NewMeshRouter(computemesh.RouterConfig{})

	svcA, baseURLA, keyA := startGatewayForOffloadTest(t, makeContendedCatalog(), routerA, nil)
	svcB, baseURLB, keyB := startGatewayForOffloadTest(t, makeContendedCatalog(), routerB, nil)

	const (
		peerAHostPort = "192.168.199.21:23333"
		peerBHostPort = "192.168.199.22:23333"
	)
	svcA.SetMeshHTTPClient(newSyntheticLANPeerHostRewritingClient(map[string]string{
		peerBHostPort: hostPortFromTestURL(t, baseURLB),
	}))
	svcB.SetMeshHTTPClient(newSyntheticLANPeerHostRewritingClient(map[string]string{
		peerAHostPort: hostPortFromTestURL(t, baseURLA),
	}))

	// Wire A <-> B cycle using valid RFC1918 peer endpoints.
	if err := routerA.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-b",
		DisplayName:     "Peer B",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + peerBHostPort + "/v1",
		RTTMs:           1.5,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	}); err != nil {
		t.Fatalf("routerA UpsertPeer: %v", err)
	}
	routerA.SetPeerAuthToken("peer-b", keyB)

	if err := routerB.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-a",
		DisplayName:     "Peer A",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + peerAHostPort + "/v1",
		RTTMs:           1.5,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	}); err != nil {
		t.Fatalf("routerB UpsertPeer: %v", err)
	}
	routerB.SetPeerAuthToken("peer-a", keyA)

	// 1. Direct request with X-Linger-Mesh-Offload-Hop: 1 refuses offload immediately.
	hopReq, _ := http.NewRequest(http.MethodPost, baseURLA+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"already hopped"}]}`))
	hopReq.Header.Set("Authorization", "Bearer "+keyA)
	hopReq.Header.Set("Content-Type", "application/json")
	hopReq.Header.Set(computemesh.HeaderMeshOffloadHop, "1")
	hopResp, err := http.DefaultClient.Do(hopReq)
	if err != nil {
		t.Fatalf("hop=1 POST: %v", err)
	}
	hopBody, _ := io.ReadAll(hopResp.Body)
	_ = hopResp.Body.Close()
	if hopResp.StatusCode != http.StatusServiceUnavailable || hopResp.Header.Get("Retry-After") == "" {
		t.Fatalf("hop=1 status=%d retry-after=%q body=%s, want 503 + Retry-After", hopResp.StatusCode, hopResp.Header.Get("Retry-After"), string(hopBody))
	}
	if routerA.OffloadStats().Selected != 0 {
		t.Fatalf("expected 0 peer selections when inbound hop=1, got %+v", routerA.OffloadStats())
	}

	// 2. Normal request (hop 0) to A -> offloads 1 hop to B -> B sees hop=1 and refuses re-offload back to A -> clean 503!
	cycleReq, _ := http.NewRequest(http.MethodPost, baseURLA+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"cycle check"}]}`))
	cycleReq.Header.Set("Authorization", "Bearer "+keyA)
	cycleReq.Header.Set("Content-Type", "application/json")
	cycleResp, err := http.DefaultClient.Do(cycleReq)
	if err != nil {
		t.Fatalf("cycle POST: %v", err)
	}
	cycleBody, _ := io.ReadAll(cycleResp.Body)
	_ = cycleResp.Body.Close()
	if cycleResp.StatusCode != http.StatusServiceUnavailable || cycleResp.Header.Get("Retry-After") == "" {
		t.Fatalf("cycle status=%d retry-after=%q body=%s, want 503 + Retry-After", cycleResp.StatusCode, cycleResp.Header.Get("Retry-After"), string(cycleBody))
	}
	if routerB.OffloadStats().Selected != 0 {
		t.Fatalf("Peer B must never re-offload back to Peer A; routerB stats=%+v", routerB.OffloadStats())
	}
}

type stubStaticOffloadRouter struct {
	target   computemesh.OffloadTarget
	failures atomic.Int64
}

func (s *stubStaticOffloadRouter) SelectOffloadPeer(_ context.Context, req computemesh.OffloadRequest) (computemesh.OffloadTarget, bool, error) {
	if len(req.ExcludePeerIDs) > 0 {
		return computemesh.OffloadTarget{}, false, nil
	}
	return s.target, true, nil
}
func (s *stubStaticOffloadRouter) RecordOffloadSuccess(string, uint64, float64) {}
func (s *stubStaticOffloadRouter) RecordOffloadFailure(string, uint64) computemesh.CircuitState {
	s.failures.Add(1)
	return computemesh.CircuitOpen
}

func TestUnifiedGateway_RejectsPublicIPRedirectAndNeverHangsOnOpenErrorBody(t *testing.T) {
	t.Parallel()

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:           "qwen3-8b",
			Name:         "Qwen 3 8B",
			Kind:         ModelKindLLM,
			Capabilities: []string{CapabilityChat},
			PiModel:      "localmodels-omlx/qwen3-8b",
			State:        "idle",
			ServedModel:  "qwen3-8b",
			Installed:    true,
		}},
		loadErr: multimodal.ErrMemoryArbiterInsufficientHeadroom,
	}

	// 1. Even if a custom MeshOffloadRouter returns a public IP, gateway rejects it fail-closed -> 503.
	pubStub := &stubStaticOffloadRouter{
		target: computemesh.OffloadTarget{
			PeerID:  "spoofed-public",
			BaseURL: "http://8.8.8.8:8000/v1",
			ModelID: "qwen3-8b",
			NextHop: 1,
		},
	}
	_, pubURL, pubKey := startGatewayForOffloadTest(t, cat, pubStub, nil)
	req1, _ := http.NewRequest(http.MethodPost, pubURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"hi"}]}`))
	req1.Header.Set("Authorization", "Bearer "+pubKey)
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatalf("public IP test POST: %v", err)
	}
	raw1, _ := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusServiceUnavailable || resp1.Header.Get("Retry-After") == "" {
		t.Fatalf("public IP status=%d body=%s, want 503 + Retry-After", resp1.StatusCode, string(raw1))
	}
	if pubStub.failures.Load() == 0 {
		t.Fatal("expected RecordOffloadFailure on disallowed public endpoint")
	}

	// 2. 302 Redirect target rejected fail-closed without ever following Location.
	var honeypotHits atomic.Int64
	honeypot := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		honeypotHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(honeypot.Close)

	const (
		redirectPeerHostPort = "192.168.199.30:23333"
		honeypotHostPort     = "192.168.199.31:23333"
	)
	redirectPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Location", "http://"+honeypotHostPort+"/v1/chat/completions")
		w.WriteHeader(http.StatusFound)
	}))
	t.Cleanup(redirectPeer.Close)

	redirRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	_ = redirRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-redirect",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + redirectPeerHostPort + "/v1",
		RTTMs:           1.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	})
	redirClient := newSyntheticLANPeerClient(map[string]string{
		redirectPeerHostPort: redirectPeer.Listener.Addr().String(),
		honeypotHostPort:     honeypot.Listener.Addr().String(),
	})
	_, redirURL, redirKey := startGatewayForOffloadTest(t, cat, redirRouter, func(o *Options) {
		o.MeshHTTPClient = redirClient
	})
	req2, _ := http.NewRequest(http.MethodPost, redirURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"hi"}]}`))
	req2.Header.Set("Authorization", "Bearer "+redirKey)
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("redirect test POST: %v", err)
	}
	raw2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusServiceUnavailable || honeypotHits.Load() != 0 {
		t.Fatalf("redirect status=%d honeypotHits=%d body=%s, want 503 and 0 redirect follows", resp2.StatusCode, honeypotHits.Load(), string(raw2))
	}

	// 3. Peer sends HTTP 502 headers and holds error body open forever -> gateway returns 503 promptly (<300ms)!
	releaseHang := make(chan struct{})
	t.Cleanup(func() { close(releaseHang) })
	hangingErrorPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, `{"error":{"message":"internal secret /Users/bob/weights`)
		if fl, ok := w.(http.Flusher); ok {
			fl.Flush()
		}
		select {
		case <-r.Context().Done():
		case <-releaseHang:
		}
	}))
	t.Cleanup(hangingErrorPeer.Close)

	const hangPeerHostPort = "192.168.199.32:23333"
	hangRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	_ = hangRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-hanging-502",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + hangPeerHostPort + "/v1",
		RTTMs:           1.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	})
	hangClient := newSyntheticLANPeerClient(map[string]string{
		hangPeerHostPort: hangingErrorPeer.Listener.Addr().String(),
	})
	_, hangURL, hangKey := startGatewayForOffloadTest(t, cat, hangRouter, func(o *Options) {
		o.MeshHTTPClient = hangClient
	})

	start := time.Now()
	req3, _ := http.NewRequest(http.MethodPost, hangURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"hi"}]}`))
	req3.Header.Set("Authorization", "Bearer "+hangKey)
	req3.Header.Set("Content-Type", "application/json")
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatalf("hanging error body POST: %v", err)
	}
	raw3, _ := io.ReadAll(resp3.Body)
	_ = resp3.Body.Close()
	elapsed := time.Since(start)
	if resp3.StatusCode != http.StatusServiceUnavailable || resp3.Header.Get("Retry-After") == "" {
		t.Fatalf("hanging error body status=%d body=%s, want 503 + Retry-After", resp3.StatusCode, string(raw3))
	}
	if elapsed > 1*time.Second {
		t.Fatalf("gateway hung on open non-2xx error body for %v (want immediate <1s close)", elapsed)
	}
	if strings.Contains(string(raw3), "/Users/bob") {
		t.Fatalf("leaked peer error body details: %s", string(raw3))
	}
}

func TestUnifiedGateway_MidStreamPeerSSEAbort_DownstreamSeesRealErrorNotCleanEOF(t *testing.T) {
	t.Parallel()

	abortedPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-abort\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen3-8b\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"partial-token\"},\"finish_reason\":null}]}\n\n")
			fl.Flush()
		}
		// Sever the peer stream mid-response without [DONE]!
		panic(http.ErrAbortHandler)
	}))
	t.Cleanup(abortedPeer.Close)

	const peerHostPort = "192.168.199.40:23333"
	peerClient := newSyntheticLANPeerClient(map[string]string{
		peerHostPort: abortedPeer.Listener.Addr().String(),
	})

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:           "qwen3-8b",
			Name:         "Qwen 3 8B",
			Kind:         ModelKindLLM,
			Capabilities: []string{CapabilityChat},
			PiModel:      "localmodels-omlx/qwen3-8b",
			State:        "idle",
			ServedModel:  "qwen3-8b",
			Installed:    true,
		}},
		loadErr: multimodal.ErrMemoryArbiterExclusiveLeaseActive,
	}

	for _, tc := range []struct {
		name string
		path string
		body string
	}{
		{
			name: "openai_chat",
			path: "/chat/completions",
			body: `{"model":"qwen3-8b","stream":true,"messages":[{"role":"user","content":"abort test"}]}`,
		},
		{
			name: "openai_responses",
			path: "/responses",
			body: `{"model":"qwen3-8b","stream":true,"input":"abort test"}`,
		},
		{
			name: "anthropic_messages",
			path: "/messages",
			body: `{"model":"qwen3-8b","max_tokens":64,"stream":true,"messages":[{"role":"user","content":"abort test"}]}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			meshRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{FailureThreshold: 5})
			_ = meshRouter.UpsertPeer(computemesh.PeerNode{
				PeerID:          "peer-aborting",
				Online:          true,
				DiscoverySource: computemesh.DiscoverySourceMDNS,
				EndpointURL:     "http://" + peerHostPort + "/v1",
				RTTMs:           1.2,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       healthyMeshPeerTelemetry(16, 24),
			})
			svc, baseURL, apiKey := startGatewayForOffloadTest(t, cat, meshRouter, func(o *Options) {
				o.MeshHTTPClient = peerClient
			})

			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
			req, _ := http.NewRequest(http.MethodPost, baseURL+tc.path, strings.NewReader(tc.body))
			req.Header.Set("Authorization", "Bearer "+apiKey)
			req.Header.Set("Content-Type", "application/json")

			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("POST %s: %v", tc.path, err)
			}
			defer func() { _ = resp.Body.Close() }()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, want 200 before mid-stream abort", resp.StatusCode)
			}
			if got := resp.Header.Get(computemesh.HeaderComputeRoute); got != computemesh.ComputeRouteMeshPeer {
				t.Fatalf("route header = %q, want %q", got, computemesh.ComputeRouteMeshPeer)
			}

			raw, readErr := io.ReadAll(resp.Body)
			if readErr == nil {
				t.Fatalf("%s: expected downstream stream read error on mid-stream peer abort, but got clean EOF! body=%s", tc.name, string(raw))
			}
			if strings.Contains(string(raw), "[DONE]") {
				t.Fatalf("%s: aborted peer stream must never emit [DONE]: %s", tc.name, string(raw))
			}

			waitUntilZero(t, 500*time.Millisecond, func() bool {
				return svc.ActiveRequestCount() == 0 && meshRouter.OffloadStats().Failed >= 1
			}, "active requests to drain and failure telemetry to settle")
		})
	}
}

func TestUnifiedGateway_MidStreamClientCancel_CancelsPeerPromptlyWithoutBreakerPenalty(t *testing.T) {
	t.Parallel()

	cancelledCh := make(chan time.Time, 4)
	var peerHits atomic.Int64
	slowPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peerHits.Add(1)
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		if fl, ok := w.(http.Flusher); ok {
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-slow\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen3-8b\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"token-1\"},\"finish_reason\":null}]}\n\n")
			fl.Flush()
		}
		<-r.Context().Done()
		select {
		case cancelledCh <- time.Now():
		default:
		}
	}))
	t.Cleanup(slowPeer.Close)

	const peerHostPort = "192.168.199.50:23333"
	peerClient := newSyntheticLANPeerClient(map[string]string{
		peerHostPort: slowPeer.Listener.Addr().String(),
	})

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:           "qwen3-8b",
			Name:         "Qwen 3 8B",
			Kind:         ModelKindLLM,
			Capabilities: []string{CapabilityChat},
			PiModel:      "localmodels-omlx/qwen3-8b",
			State:        "idle",
			ServedModel:  "qwen3-8b",
			Installed:    true,
		}},
		loadErr: multimodal.ErrMemoryArbiterExclusiveLeaseActive,
	}
	meshRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{FailureThreshold: 1})
	_ = meshRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-slow",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + peerHostPort + "/v1",
		RTTMs:           1.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	})

	svc, baseURL, apiKey := startGatewayForOffloadTest(t, cat, meshRouter, func(o *Options) {
		o.MeshHTTPClient = peerClient
	})
	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}

	ctx, cancel := context.WithCancel(t.Context())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","stream":true,"messages":[{"role":"user","content":"slow"}]}`))
	req.Header.Set("Authorization", "Bearer "+apiKey)
	req.Header.Set("Content-Type", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("POST: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	_ = readFirstGatewaySSEChunk(t, resp.Body)

	cancelAt := time.Now()
	cancel()

	var peerCancelledAt time.Time
	select {
	case peerCancelledAt = <-cancelledCh:
	case <-time.After(2 * time.Second):
		t.Fatal("peer r.Context().Done() did not fire after client cancel")
	}
	if latency := peerCancelledAt.Sub(cancelAt); latency >= 200*time.Millisecond {
		t.Fatalf("peer cancel latency = %v, want < 200ms", latency)
	}
	if peerHits.Load() != 1 {
		t.Fatalf("peerHits = %d, want 1 (zero retries on client cancel)", peerHits.Load())
	}

	waitUntilZero(t, 500*time.Millisecond, func() bool {
		return svc.ActiveRequestCount() == 0
	}, "active requests to drain to 0")

	// Client cancel must NOT trip the healthy peer's circuit breaker (FailureThreshold=1).
	for _, st := range meshRouter.SnapshotPeers() {
		if st.PeerID == "peer-slow" && (st.CircuitState != computemesh.CircuitClosed || st.ConsecutiveFailures != 0) {
			t.Fatalf("client cancel penalized healthy peer circuit: %+v", st)
		}
	}
}
