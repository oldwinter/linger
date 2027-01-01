package unifiedgateway

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computemesh"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
)

func TestPeerTargetEndpointURL_3315_RejectsLoopbackUnspecifiedIMDSAndAcceptsBenignLAN(t *testing.T) {
	t.Parallel()

	rejected := []string{
		"http://127.0.0.1:18765",
		"http://127.1.2.3:8080",
		"http://[::1]:18765",
		"http://[::ffff:127.0.0.1]:18765",
		"http://localhost:18765",
		"http://foo.localhost:18765",
		"http://localhost.:18765",
		"http://localhost.local:18765",
		"http://0.0.0.0:18765",
		"http://[::]:18765",
		"http://[::ffff:0.0.0.0]:18765",
		"http://2130706433:18765",
		"http://0x7f000001:18765",
		"http://0177.0.0.1:18765",
		"http://169.254.169.254:80",
		"http://100.100.100.200:80",
		"http://[fd00:ec2::254]:80",
		"http://[fe80::1]:18765",
		"http://224.0.0.1:18765",
		"http://8.8.8.8:18080",
		// Self LAN endpoints (IPv4 and non-canonical IPv6 ULA form) must also be rejected.
		"http://192.168.1.99:18080",
		"http://[FD00:0000::99]:18080",
	}

	selfEndpoints := []string{"127.0.0.1:18080", "192.168.1.99:18080", "[fd00::99]:18080"}
	for _, raw := range rejected {
		if target, err := peerTargetEndpointURL(raw, "/chat/completions", selfEndpoints); !errors.Is(err, computemesh.ErrDisallowedOffloadEndpoint) {
			t.Fatalf("peerTargetEndpointURL(%q) = (%q, %v), want ErrDisallowedOffloadEndpoint", raw, target, err)
		}
	}

	allowed := []struct {
		raw  string
		want string
	}{
		{raw: "http://192.168.1.50:18080", want: "http://192.168.1.50:18080/v1/chat/completions"},
		{raw: "http://10.0.0.5:18080", want: "http://10.0.0.5:18080/v1/chat/completions"},
		{raw: "http://172.16.0.5:18080", want: "http://172.16.0.5:18080/v1/chat/completions"},
		{raw: "http://100.64.1.5:18080", want: "http://100.64.1.5:18080/v1/chat/completions"},
		{raw: "http://[fd00::5]:18080", want: "http://[fd00::5]:18080/v1/chat/completions"},
		{raw: "http://mac-studio.local:18080/v1", want: "http://mac-studio.local:18080/v1/chat/completions"},
		{raw: "https://mac-studio.tail99aa.ts.net:18080/v1", want: "https://mac-studio.tail99aa.ts.net:18080/v1/chat/completions"},
	}
	for _, tc := range allowed {
		got, err := peerTargetEndpointURL(tc.raw, "/chat/completions", selfEndpoints)
		if err != nil || got != tc.want {
			t.Fatalf("peerTargetEndpointURL(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}
}

func TestUnifiedGateway_3315_LoopbackSSRFAndBearerTokenLeakBlockedEndToEnd(t *testing.T) {
	t.Parallel()

	const peerSecret = "sk-lx-peer-secret-3315-never-to-loopback"
	var (
		victimHits   atomic.Int64
		leakedTokens atomic.Int64
	)

	// Simulate an unrelated privileged local loopback service on another port.
	victim := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		victimHits.Add(1)
		if strings.Contains(r.Header.Get("Authorization"), peerSecret) {
			leakedTokens.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(victim.Close)

	victimHostPort := hostPortFromTestURL(t, victim.URL)
	_, victimPort, ok := strings.Cut(victimHostPort, ":")
	if !ok {
		t.Fatalf("unexpected victim hostPort %q", victimHostPort)
	}

	cat := &fakeCatalog{
		models: []ModelInfo{
			{
				ID:           "qwen3-8b",
				Name:         "Qwen 3 8B",
				Kind:         ModelKindLLM,
				Capabilities: []string{CapabilityChat},
				PiModel:      "localmodels-omlx/qwen3-8b",
				State:        "idle",
				ServedModel:  "qwen3-8b",
				Installed:    true,
			},
			{
				ID:           "bge-m3",
				Name:         "BGE M3",
				Kind:         ModelKindEmbedding,
				Capabilities: []string{CapabilityEmbedding},
				PiModel:      "omlx-embed:bge-m3",
				State:        "idle",
				ServedModel:  "bge-m3",
				Installed:    true,
			},
		},
		loadErr: multimodal.ErrMemoryArbiterExclusiveLeaseActive,
	}

	attackBaseURLs := []string{
		fmt.Sprintf("http://127.0.0.1:%s", victimPort),
		fmt.Sprintf("http://127.1.2.3:%s", victimPort),
		fmt.Sprintf("http://[::1]:%s", victimPort),
		fmt.Sprintf("http://[::ffff:127.0.0.1]:%s", victimPort),
		fmt.Sprintf("http://localhost:%s", victimPort),
		fmt.Sprintf("http://foo.localhost:%s", victimPort),
		fmt.Sprintf("http://localhost.:%s", victimPort),
		fmt.Sprintf("http://0.0.0.0:%s", victimPort),
		fmt.Sprintf("http://[::]:%s", victimPort),
		fmt.Sprintf("http://2130706433:%s", victimPort),
		fmt.Sprintf("http://0x7f000001:%s", victimPort),
		fmt.Sprintf("http://0177.0.0.1:%s", victimPort),
		"http://169.254.169.254:80",
	}

	for _, attackURL := range attackBaseURLs {
		t.Run("mesh_router_"+attackURL, func(t *testing.T) {
			router := computemesh.NewMeshRouter(computemesh.RouterConfig{})
			_ = router.UpsertPeer(computemesh.PeerNode{
				PeerID:          "rogue-peer",
				Online:          true,
				DiscoverySource: computemesh.DiscoverySourceMDNS,
				EndpointURL:     attackURL,
				RTTMs:           0.5,
				LoadedModels:    []string{"qwen3-8b", "bge-m3"},
				Telemetry:       healthyMeshPeerTelemetry(64, 128),
			})
			router.SetPeerAuthToken("rogue-peer", peerSecret)

			// Use production default MeshHTTPClient (nil override).
			_, gwURL, gwKey := startGatewayForOffloadTest(t, cat, router, nil)

			for _, ep := range []struct {
				path string
				body string
			}{
				{path: "/chat/completions", body: `{"model":"qwen3-8b","messages":[{"role":"user","content":"probe"}]}`},
				{path: "/embeddings", body: `{"model":"bge-m3","input":"probe"}`},
			} {
				req, _ := http.NewRequest(http.MethodPost, gwURL+ep.path, strings.NewReader(ep.body))
				req.Header.Set("Authorization", "Bearer "+gwKey)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("POST %s: %v", ep.path, err)
				}
				raw, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("POST %s attack=%q status=%d body=%s, want 503", ep.path, attackURL, resp.StatusCode, string(raw))
				}
				if strings.Contains(string(raw), peerSecret) {
					t.Fatalf("POST %s leaked peer secret token", ep.path)
				}
			}
		})

		t.Run("custom_router_bypass_"+attackURL, func(t *testing.T) {
			stub := &stubStaticOffloadRouter{
				target: computemesh.OffloadTarget{
					PeerID:    "bypass-peer",
					BaseURL:   attackURL,
					ModelID:   "qwen3-8b",
					NextHop:   1,
					AuthToken: peerSecret,
				},
			}
			// Use production default MeshHTTPClient (nil override).
			_, gwURL, gwKey := startGatewayForOffloadTest(t, cat, stub, nil)

			for _, ep := range []struct {
				path string
				body string
			}{
				{path: "/chat/completions", body: `{"model":"qwen3-8b","messages":[{"role":"user","content":"probe"}]}`},
				{path: "/embeddings", body: `{"model":"bge-m3","input":"probe"}`},
			} {
				req, _ := http.NewRequest(http.MethodPost, gwURL+ep.path, strings.NewReader(ep.body))
				req.Header.Set("Authorization", "Bearer "+gwKey)
				req.Header.Set("Content-Type", "application/json")
				resp, err := http.DefaultClient.Do(req)
				if err != nil {
					t.Fatalf("POST %s: %v", ep.path, err)
				}
				raw, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusServiceUnavailable {
					t.Fatalf("POST %s bypass=%q status=%d body=%s, want 503", ep.path, attackURL, resp.StatusCode, string(raw))
				}
				if strings.Contains(string(raw), peerSecret) {
					t.Fatalf("POST %s leaked peer secret token", ep.path)
				}
			}
			if stub.failures.Load() == 0 {
				t.Fatalf("expected RecordOffloadFailure for disallowed target %q", attackURL)
			}
		})
	}

	if victimHits.Load() != 0 || leakedTokens.Load() != 0 {
		t.Fatalf("loopback SSRF leaked to victim service: hits=%d leakedTokens=%d, want 0/0",
			victimHits.Load(), leakedTokens.Load())
	}
}

func TestUnifiedGateway_3315_RedirectNeverLeaksPeerBearerTokenToLoopback(t *testing.T) {
	t.Parallel()

	const peerSecret = "sk-lx-peer-secret-redirect-3315"
	var (
		victimHits   atomic.Int64
		leakedTokens atomic.Int64
	)

	victim := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		victimHits.Add(1)
		if strings.Contains(r.Header.Get("Authorization"), peerSecret) {
			leakedTokens.Add(1)
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(victim.Close)

	var peerHits atomic.Int64
	maliciousPeer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		peerHits.Add(1)
		w.Header().Set("Location", victim.URL+"/v1/chat/completions")
		w.WriteHeader(http.StatusTemporaryRedirect)
	}))
	t.Cleanup(maliciousPeer.Close)

	const peerHostPort = "192.168.199.91:18080"
	router := computemesh.NewMeshRouter(computemesh.RouterConfig{})
	_ = router.UpsertPeer(computemesh.PeerNode{
		PeerID:          "peer-307-loopback",
		Online:          true,
		DiscoverySource: computemesh.DiscoverySourceMDNS,
		EndpointURL:     "http://" + peerHostPort + "/v1",
		RTTMs:           1.0,
		LoadedModels:    []string{"qwen3-8b"},
		Telemetry:       healthyMeshPeerTelemetry(32, 64),
	})
	router.SetPeerAuthToken("peer-307-loopback", peerSecret)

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

	peerClient := newSyntheticLANPeerClient(map[string]string{
		peerHostPort: maliciousPeer.Listener.Addr().String(),
	})
	_, gwURL, gwKey := startGatewayForOffloadTest(t, cat, router, func(o *Options) {
		o.MeshHTTPClient = peerClient
	})

	req, _ := http.NewRequest(http.MethodPost, gwURL+"/chat/completions", strings.NewReader(`{"model":"qwen3-8b","messages":[{"role":"user","content":"redirect"}]}`))
	req.Header.Set("Authorization", "Bearer "+gwKey)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST redirect: %v", err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("redirect status = %d, want 503", resp.StatusCode)
	}
	if peerHits.Load() == 0 {
		t.Fatal("expected initial request to reach malicious peer before 307 rejection")
	}
	if victimHits.Load() != 0 || leakedTokens.Load() != 0 {
		t.Fatalf("307 redirect leaked to loopback victim: hits=%d leakedTokens=%d, want 0/0",
			victimHits.Load(), leakedTokens.Load())
	}
}
