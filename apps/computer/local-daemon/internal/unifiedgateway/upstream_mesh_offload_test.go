package unifiedgateway

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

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

	meshRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	if err := meshRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-mac-studio",
		DisplayName:     "Mac Studio Peer",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     mockPeer.URL + "/v1",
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

	svc, baseURL, apiKey := startGatewayForOffloadTest(t, cat, nil, nil)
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

	_, baseURLA, keyA := startGatewayForOffloadTest(t, makeContendedCatalog(), routerA, nil)
	_, baseURLB, keyB := startGatewayForOffloadTest(t, makeContendedCatalog(), routerB, nil)

	// Wire A <-> B cycle: A points to B and B points back to A!
	if err := routerA.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-b",
		DisplayName:     "Peer B",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     baseURLB,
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
		EndpointURL:     baseURLA,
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

	redirectPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Location", honeypot.URL+"/v1/chat/completions")
		w.WriteHeader(http.StatusFound)
	}))
	t.Cleanup(redirectPeer.Close)

	redirRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	_ = redirRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-redirect",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     redirectPeer.URL + "/v1",
		RTTMs:           1.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	})
	_, redirURL, redirKey := startGatewayForOffloadTest(t, cat, redirRouter, nil)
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

	hangRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	_ = hangRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-hanging-502",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     hangingErrorPeer.URL + "/v1",
		RTTMs:           1.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	})
	_, hangURL, hangKey := startGatewayForOffloadTest(t, cat, hangRouter, nil)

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
				EndpointURL:     abortedPeer.URL + "/v1",
				RTTMs:           1.2,
				LoadedModels:    []string{"qwen3-8b"},
				Telemetry:       healthyMeshPeerTelemetry(16, 24),
			})
			svc, baseURL, apiKey := startGatewayForOffloadTest(t, cat, meshRouter, nil)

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
		EndpointURL:     slowPeer.URL + "/v1",
		RTTMs:           1.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	})

	svc, baseURL, apiKey := startGatewayForOffloadTest(t, cat, meshRouter, nil)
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

func TestUnifiedGateway_UnhealthyDeadPeerFallbackAndConcurrentOffloadStorm(t *testing.T) {
	t.Parallel()

	deadPort := freeLoopbackPort(t)
	deadURL := fmt.Sprintf("http://127.0.0.1:%d/v1", deadPort)

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "qwen3-8b",
			Name:           "Qwen 3 8B",
			Kind:           ModelKindLLM,
			Capabilities:   []string{CapabilityChat},
			PiModel:        "localmodels-omlx/qwen3-8b",
			State:          "idle",
			ServedModel:    "qwen3-8b",
			MaxConcurrency: 8,
			Installed:      true,
		}},
		loadErr: &stubArbiterError{
			code:      localmodels.CodeMemoryArbiterExclusiveLeaseActive,
			retryable: true,
			msg:       "secret-host-allocation-999999999",
		},
	}

	// 1. Dead peer alone -> falls back cleanly to sanitized 503 + Retry-After with zero secret leaks.
	deadRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{FailureThreshold: 2})
	_ = deadRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-dead",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     deadURL,
		RTTMs:           1.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(16, 24),
	})
	deadRouter.SetPeerAuthToken("peer-dead", "sk-lx-dead-peer-secret")

	_, deadGwURL, deadGwKey := startGatewayForOffloadTest(t, cat, deadRouter, nil)
	deadReq, _ := http.NewRequest(http.MethodPost, deadGwURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"hello"}]}`))
	deadReq.Header.Set("Authorization", "Bearer "+deadGwKey)
	deadReq.Header.Set("Content-Type", "application/json")
	deadResp, err := http.DefaultClient.Do(deadReq)
	if err != nil {
		t.Fatalf("dead peer POST: %v", err)
	}
	deadRaw, _ := io.ReadAll(deadResp.Body)
	_ = deadResp.Body.Close()
	if deadResp.StatusCode != http.StatusServiceUnavailable || deadResp.Header.Get("Retry-After") == "" {
		t.Fatalf("dead peer status=%d retry-after=%q body=%s, want 503 + Retry-After", deadResp.StatusCode, deadResp.Header.Get("Retry-After"), string(deadRaw))
	}
	for _, secret := range []string{"secret-host-allocation-999999999", "sk-lx-dead-peer-secret", fmt.Sprintf("%d", deadPort)} {
		if strings.Contains(string(deadRaw), secret) {
			t.Fatalf("dead peer 503 leaked %q: %s", secret, string(deadRaw))
		}
	}

	// 2. Concurrent offload storm (dead primary + live secondary LAN peer, mixed JSON & SSE).
	livePeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if bytes.Contains(raw, []byte(`"stream":true`)) {
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-storm\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen3-8b\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"storm-sse-ok\"},\"finish_reason\":null}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-storm\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen3-8b\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"chatcmpl-storm-j","object":"chat.completion","created":1700000000,"model":"qwen3-8b","choices":[{"index":0,"message":{"role":"assistant","content":"storm-json-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`)
	}))
	t.Cleanup(livePeer.Close)

	stormRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{FailureThreshold: 2})
	_ = stormRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-dead-primary",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     deadURL,
		RTTMs:           0.8,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(20, 24),
	})
	_ = stormRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-live-secondary",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     livePeer.URL + "/v1",
		RTTMs:           2.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(18, 24),
	})

	stormSvc, stormURL, stormKey := startGatewayForOffloadTest(t, cat, stormRouter, nil)

	const workers = 24
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			isStream := idx%2 == 1
			body := fmt.Sprintf(`{"model":"qwen3-8b","stream":%t,"messages":[{"role":"user","content":"storm-%d"}]}`, isStream, idx)
			req, _ := http.NewRequest(http.MethodPost, stormURL+"/chat/completions", strings.NewReader(body))
			req.Header.Set("Authorization", "Bearer "+stormKey)
			req.Header.Set("Content-Type", "application/json")
			resp, reqErr := http.DefaultClient.Do(req)
			if reqErr != nil {
				errCh <- fmt.Errorf("worker %d Do: %w", idx, reqErr)
				return
			}
			raw, readErr := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if readErr != nil {
				errCh <- fmt.Errorf("worker %d read: %w", idx, readErr)
				return
			}
			if resp.StatusCode != http.StatusOK {
				errCh <- fmt.Errorf("worker %d status=%d body=%s", idx, resp.StatusCode, string(raw))
				return
			}
			if resp.Header.Get(computemesh.HeaderComputeRoute) != computemesh.ComputeRouteMeshPeer {
				errCh <- fmt.Errorf("worker %d missing mesh-peer route header", idx)
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for e := range errCh {
		t.Fatal(e)
	}

	waitUntilZero(t, 500*time.Millisecond, func() bool {
		return stormSvc.ActiveRequestCount() == 0
	}, "storm active requests to drain to 0")
}

type leaseDenyingCatalog struct {
	*fakeCatalog
	leaseErr error
}

func (c *leaseDenyingCatalog) AcquireLeaseWithError(string) (func(), error) {
	return func() {}, c.leaseErr
}

func TestUnifiedGateway_LeaseContentionAndLocal503FailoverToMeshPeer(t *testing.T) {
	t.Parallel()

	mockPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/embeddings") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"object":"list","model":"bge-m3","data":[{"object":"embedding","index":0,"embedding":[0.5,0.5]}],"usage":{"prompt_tokens":2,"total_tokens":2}}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"chatcmpl-failover","object":"chat.completion","created":1700000000,"model":"qwen3-8b","choices":[{"index":0,"message":{"role":"assistant","content":"local503-offloaded-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":3,"total_tokens":7}}`)
	}))
	t.Cleanup(mockPeer.Close)

	meshRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	_ = meshRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-ready",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     mockPeer.URL + "/v1",
		RTTMs:           1.1,
		LoadedModels:    []string{"qwen3-8b", "bge-m3"},
		Telemetry:       healthyMeshPeerTelemetry(32, 64),
	})

	localBusyBackend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, `{"error":{"message":"local slot busy"}}`)
	}))
	t.Cleanup(localBusyBackend.Close)

	// 1. Loaded model whose AcquireLeaseWithError returns ExclusiveLease -> offloads to peer.
	leaseCat := &leaseDenyingCatalog{
		fakeCatalog: &fakeCatalog{
			models: []ModelInfo{{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "loaded",
				BaseURL:      localBusyBackend.URL,
				ServedModel:  "qwen3-8b",
				Installed:    true,
			}},
		},
		leaseErr: multimodal.ErrMemoryArbiterExclusiveLeaseActive,
	}
	_, leaseURL, leaseKey := startGatewayForOffloadTest(t, leaseCat, meshRouter, nil)
	req1, _ := http.NewRequest(http.MethodPost, leaseURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"lease contention"}]}`))
	req1.Header.Set("Authorization", "Bearer "+leaseKey)
	req1.Header.Set("Content-Type", "application/json")
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatalf("lease contention POST: %v", err)
	}
	raw1, _ := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK || resp1.Header.Get(computemesh.HeaderComputeRoute) != computemesh.ComputeRouteMeshPeer {
		t.Fatalf("lease contention offload status=%d route=%q body=%s", resp1.StatusCode, resp1.Header.Get(computemesh.HeaderComputeRoute), string(raw1))
	}

	// 2. Loaded models whose local backend returns HTTP 503 local-busy -> offloads Chat & Embeddings to peer!
	busyCat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "loaded",
				BaseURL:      localBusyBackend.URL,
				ServedModel:  "qwen3-8b",
				Installed:    true,
			},
			{
				ID:           "bge-m3",
				Name:         "BGE M3",
				Kind:         ModelKindEmbedding,
				Capabilities: []string{CapabilityEmbedding},
				PiModel:      "omlx-embed:bge-m3",
				State:        "loaded",
				BaseURL:      localBusyBackend.URL,
				ServedModel:  "bge-m3",
				Installed:    true,
			},
		},
	}
	_, busyURL, busyKey := startGatewayForOffloadTest(t, busyCat, meshRouter, nil)

	for _, ep := range []struct {
		path string
		body string
	}{
		{path: "/chat/completions", body: `{"model":"qwen3-8b","messages":[{"role":"user","content":"local 503"}]}`},
		{path: "/embeddings", body: `{"model":"bge-m3","input":"local 503 embed"}`},
	} {
		req, _ := http.NewRequest(http.MethodPost, busyURL+ep.path, strings.NewReader(ep.body))
		req.Header.Set("Authorization", "Bearer "+busyKey)
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("local 503 %s: %v", ep.path, doErr)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get(computemesh.HeaderComputeRoute) != computemesh.ComputeRouteMeshPeer {
			t.Fatalf("local 503 %s status=%d route=%q body=%s", ep.path, resp.StatusCode, resp.Header.Get(computemesh.HeaderComputeRoute), string(raw))
		}
	}

	// 3. Enabling Air-Gapped Mode refuses LAN peer offload immediately with clean 503.
	airgapSvc, airgapURL, airgapKey := startGatewayForOffloadTest(t, leaseCat, meshRouter, nil)
	airgapSvc.SetAirgapEnabled(true)
	agReq, _ := http.NewRequest(http.MethodPost, airgapURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"airgapped"}]}`))
	agReq.Header.Set("Authorization", "Bearer "+airgapKey)
	agReq.Header.Set("Content-Type", "application/json")
	agResp, err := http.DefaultClient.Do(agReq)
	if err != nil {
		t.Fatalf("airgapped POST: %v", err)
	}
	_, _ = io.ReadAll(agResp.Body)
	_ = agResp.Body.Close()
	if agResp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("airgapped status = %d, want 503", agResp.StatusCode)
	}
}

func TestUnifiedGateway_SaturatedLocalConcurrencyOffloadsOverflowToMeshPeerAndPreservesLocal429(t *testing.T) {
	t.Parallel()

	localEntered := make(chan struct{}, 4)
	releaseLocal := make(chan struct{})
	var localCompleted atomic.Int64

	localBackend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case localEntered <- struct{}{}:
		default:
		}
		select {
		case <-releaseLocal:
		case <-r.Context().Done():
			return
		}
		localCompleted.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"chatcmpl-local-ok","object":"chat.completion","created":1700000000,"model":"qwen3-8b","choices":[{"index":0,"message":{"role":"assistant","content":"local-slot-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`)
	}))
	t.Cleanup(localBackend.Close)

	var peerHits atomic.Int64
	mockPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peerHits.Add(1)
		raw, _ := io.ReadAll(r.Body)
		if bytes.Contains(raw, []byte(`"stream":true`)) {
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-overflow-sse\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen3-8b\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"overflow-peer-sse-ok\"},\"finish_reason\":null}]}\n\n")
			_, _ = io.WriteString(w, "data: {\"id\":\"chatcmpl-overflow-sse\",\"object\":\"chat.completion.chunk\",\"created\":1700000000,\"model\":\"qwen3-8b\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
			_, _ = io.WriteString(w, "data: [DONE]\n\n")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"chatcmpl-overflow-json","object":"chat.completion","created":1700000000,"model":"qwen3-8b","choices":[{"index":0,"message":{"role":"assistant","content":"overflow-peer-json-ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}`)
	}))
	t.Cleanup(mockPeer.Close)

	meshRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	if err := meshRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-overflow",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     mockPeer.URL + "/v1",
		RTTMs:           1.4,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(24, 32),
	}); err != nil {
		t.Fatalf("UpsertPeer: %v", err)
	}

	cat := &fakeCatalog{
		models: []ModelInfo{{
			ID:             "qwen3-8b",
			Name:           "Qwen 3 8B",
			Kind:           ModelKindLLM,
			Capabilities:   []string{CapabilityChat},
			PiModel:        "localmodels-omlx/qwen3-8b",
			State:          "loaded",
			BaseURL:        localBackend.URL,
			ServedModel:    "qwen3-8b",
			MaxConcurrency: 1,
			Installed:      true,
		}},
	}

	svc, baseURL, apiKey := startGatewayForOffloadTest(t, cat, meshRouter, func(o *Options) {
		o.MaxWaiters = 1
		o.QueueTimeout = 5 * time.Second
	})

	doLocalReq := func() (int, string, string, error) {
		req, _ := http.NewRequest(http.MethodPost, baseURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"hold"}]}`))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			return 0, "", "", err
		}
		raw, readErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode, resp.Header.Get(computemesh.HeaderComputeRoute), string(raw), readErr
	}

	type localOutcome struct {
		status int
		route  string
		body   string
		err    error
	}
	req1Ch := make(chan localOutcome, 1)
	go func() {
		st, rt, bd, err := doLocalReq()
		req1Ch <- localOutcome{status: st, route: rt, body: bd, err: err}
	}()

	select {
	case <-localEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("request 1 did not occupy active local slot")
	}

	req2Ch := make(chan localOutcome, 1)
	go func() {
		st, rt, bd, err := doLocalReq()
		req2Ch <- localOutcome{status: st, route: rt, body: bd, err: err}
	}()

	waitUntilZero(t, 2*time.Second, func() bool {
		return svc.limiter.ActiveFor("qwen3-8b") == 1 && svc.limiter.WaitersFor("qwen3-8b") == 1
	}, "request 2 to fill the local wait queue (active=1, waiters=1)")

	// Overflow requests (JSON & SSE across Chat, Responses, Anthropic Messages) must offload to LAN peer instead of returning 429!
	for _, tc := range []struct {
		name string
		path string
		body string
		want string
	}{
		{
			name: "overflow_chat_json",
			path: "/chat/completions",
			body: `{"model":"qwen3-8b","stream":false,"messages":[{"role":"user","content":"overflow"}]}`,
			want: "overflow-peer-json-ok",
		},
		{
			name: "overflow_chat_sse",
			path: "/chat/completions",
			body: `{"model":"qwen3-8b","stream":true,"messages":[{"role":"user","content":"overflow"}]}`,
			want: "overflow-peer-sse-ok",
		},
		{
			name: "overflow_responses_json",
			path: "/responses",
			body: `{"model":"qwen3-8b","stream":false,"input":"overflow"}`,
			want: "overflow-peer-json-ok",
		},
		{
			name: "overflow_anthropic_json",
			path: "/messages",
			body: `{"model":"qwen3-8b","max_tokens":32,"stream":false,"messages":[{"role":"user","content":"overflow"}]}`,
			want: "overflow-peer-json-ok",
		},
	} {
		req, _ := http.NewRequest(http.MethodPost, baseURL+tc.path, strings.NewReader(tc.body))
		req.Header.Set("Authorization", "Bearer "+apiKey)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s Do: %v", tc.name, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || resp.Header.Get(computemesh.HeaderComputeRoute) != computemesh.ComputeRouteMeshPeer {
			t.Fatalf("%s status=%d route=%q body=%s, want 200 mesh-peer", tc.name, resp.StatusCode, resp.Header.Get(computemesh.HeaderComputeRoute), string(raw))
		}
		if !strings.Contains(string(raw), tc.want) {
			t.Fatalf("%s missing %q in %s", tc.name, tc.want, string(raw))
		}
	}

	// Local slot and lease ownership for in-flight + queued local requests must remain intact!
	if svc.limiter.ActiveFor("qwen3-8b") != 1 || svc.limiter.WaitersFor("qwen3-8b") != 1 {
		t.Fatalf("local gate mutated during overflow offload: active=%d waiters=%d", svc.limiter.ActiveFor("qwen3-8b"), svc.limiter.WaitersFor("qwen3-8b"))
	}
	if cat.activeLeases.Load() != 1 {
		t.Fatalf("activeLeases = %d, want 1 while request 1 holds local lease", cat.activeLeases.Load())
	}

	// When mesh offload is disallowed (hop=1 or no router), saturated local concurrency must preserve HTTP 429 model_concurrency_limit!
	hopReq, _ := http.NewRequest(http.MethodPost, baseURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"hop-1-overflow"}]}`))
	hopReq.Header.Set("Authorization", "Bearer "+apiKey)
	hopReq.Header.Set("Content-Type", "application/json")
	hopReq.Header.Set(computemesh.HeaderMeshOffloadHop, "1")
	hopResp, err := http.DefaultClient.Do(hopReq)
	if err != nil {
		t.Fatalf("hop=1 overflow Do: %v", err)
	}
	hopRaw, _ := io.ReadAll(hopResp.Body)
	_ = hopResp.Body.Close()
	if hopResp.StatusCode != http.StatusTooManyRequests || !strings.Contains(string(hopRaw), "model_concurrency_limit") || hopResp.Header.Get("Retry-After") == "" {
		t.Fatalf("hop=1 overflow status=%d retry-after=%q body=%s, want 429 model_concurrency_limit + Retry-After", hopResp.StatusCode, hopResp.Header.Get("Retry-After"), string(hopRaw))
	}

	svc.SetMeshOffloadRouter(nil)
	noMeshReq, _ := http.NewRequest(http.MethodPost, baseURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"no-mesh-overflow"}]}`))
	noMeshReq.Header.Set("Authorization", "Bearer "+apiKey)
	noMeshReq.Header.Set("Content-Type", "application/json")
	noMeshResp, err := http.DefaultClient.Do(noMeshReq)
	if err != nil {
		t.Fatalf("no-mesh overflow Do: %v", err)
	}
	noMeshRaw, _ := io.ReadAll(noMeshResp.Body)
	_ = noMeshResp.Body.Close()
	if noMeshResp.StatusCode != http.StatusTooManyRequests || !strings.Contains(string(noMeshRaw), "model_concurrency_limit") {
		t.Fatalf("no-mesh overflow status=%d body=%s, want 429 model_concurrency_limit", noMeshResp.StatusCode, string(noMeshRaw))
	}

	// Release local backend -> both active request 1 and queued request 2 complete locally and drain slots/leases to 0.
	close(releaseLocal)
	for idx, ch := range []chan localOutcome{req1Ch, req2Ch} {
		out := <-ch
		if out.err != nil || out.status != http.StatusOK || out.route != "" || !strings.Contains(out.body, "local-slot-ok") {
			t.Fatalf("local request %d failed: status=%d route=%q err=%v body=%s", idx+1, out.status, out.route, out.err, out.body)
		}
	}
	if localCompleted.Load() != 2 || peerHits.Load() != 4 {
		t.Fatalf("localCompleted=%d (want 2), peerHits=%d (want 4)", localCompleted.Load(), peerHits.Load())
	}
	waitUntilZero(t, 500*time.Millisecond, func() bool {
		return svc.ActiveRequestCount() == 0 && svc.limiter.ActiveFor("qwen3-8b") == 0 && cat.activeLeases.Load() == 0
	}, "local active requests, slots, and leases to drain to 0")
}
