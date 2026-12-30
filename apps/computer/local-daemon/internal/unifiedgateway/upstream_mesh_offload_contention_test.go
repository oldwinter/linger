package unifiedgateway

import (
	"bytes"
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
)

func TestUnifiedGateway_UnhealthyDeadPeerFallbackAndConcurrentOffloadStorm(t *testing.T) {
	t.Parallel()

	deadPort := freeLoopbackPort(t)
	deadPeerHostPort := fmt.Sprintf("192.168.199.60:%d", deadPort)
	deadURL := "http://" + deadPeerHostPort + "/v1"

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

	deadClient := newSyntheticLANPeerClient(map[string]string{
		deadPeerHostPort: fmt.Sprintf("127.0.0.1:%d", deadPort),
	})
	_, deadGwURL, deadGwKey := startGatewayForOffloadTest(t, cat, deadRouter, func(o *Options) {
		o.MeshHTTPClient = deadClient
	})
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

	const livePeerHostPort = "192.168.199.61:23333"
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
		EndpointURL:     "http://" + livePeerHostPort + "/v1",
		RTTMs:           2.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(18, 24),
	})

	stormClient := newSyntheticLANPeerClient(map[string]string{
		deadPeerHostPort: fmt.Sprintf("127.0.0.1:%d", deadPort),
		livePeerHostPort: livePeer.Listener.Addr().String(),
	})
	stormSvc, stormURL, stormKey := startGatewayForOffloadTest(t, cat, stormRouter, func(o *Options) {
		o.MeshHTTPClient = stormClient
	})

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

	const peerHostPort = "192.168.199.70:23333"
	peerClient := newSyntheticLANPeerClient(map[string]string{
		peerHostPort: mockPeer.Listener.Addr().String(),
	})

	meshRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	_ = meshRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-ready",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + peerHostPort + "/v1",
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
	_, leaseURL, leaseKey := startGatewayForOffloadTest(t, leaseCat, meshRouter, func(o *Options) {
		o.MeshHTTPClient = peerClient
	})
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
	_, busyURL, busyKey := startGatewayForOffloadTest(t, busyCat, meshRouter, func(o *Options) {
		o.MeshHTTPClient = peerClient
	})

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
	airgapSvc, airgapURL, airgapKey := startGatewayForOffloadTest(t, leaseCat, meshRouter, func(o *Options) {
		o.MeshHTTPClient = peerClient
	})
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

	const peerHostPort = "192.168.199.80:23333"
	peerClient := newSyntheticLANPeerClient(map[string]string{
		peerHostPort: mockPeer.Listener.Addr().String(),
	})

	meshRouter := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	if err := meshRouter.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-overflow",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + peerHostPort + "/v1",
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
		o.MeshHTTPClient = peerClient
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
