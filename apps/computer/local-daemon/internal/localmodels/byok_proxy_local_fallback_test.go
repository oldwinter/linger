package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestByokPathProxyAirlockLiveLocalFallbackEndToEnd(t *testing.T) {
	t.Parallel()

	const (
		cloudKey     = "sk-cloud-byok-secret-token-8888"
		localOMLXKey = "omlx-descriptor-secret-token-4444"
		localServed  = "Qwen3.5-9B-oQ4e"
	)

	pemKey := strings.Join([]string{
		"-----BEGIN " + "PRIVATE KEY-----",
		"BYOKPROXYLOCALFALLBACKKEY777",
		"-----END " + "PRIVATE KEY-----",
	}, "\n")

	var cloudHits atomic.Int32
	cloudUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"cloud upstream hit"}}]}`)
	}))
	defer cloudUpstream.Close()

	var localHits atomic.Int32
	localOMLX := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		localHits.Add(1)
		if r.URL.Path != "/v1/chat/completions" {
			t.Errorf("local oMLX path = %q, want /v1/chat/completions", r.URL.Path)
		}
		if strings.Contains(r.URL.String(), "/p/") {
			t.Errorf("capability token prefix leaked to local oMLX URL: %q", r.URL.String())
		}
		if got := r.Header.Get("Authorization"); got != "Bearer "+localOMLXKey {
			t.Errorf("local oMLX Authorization = %q, want Bearer descriptor key", got)
		}
		if r.Header.Get("x-api-key") != "" || strings.Contains(r.Header.Get("Authorization"), cloudKey) {
			t.Errorf("cloud BYOK credential leaked to local oMLX: %v", r.Header)
		}
		raw, _ := io.ReadAll(r.Body)
		var reqDoc struct {
			Model  string `json:"model"`
			Stream bool   `json:"stream"`
		}
		_ = json.Unmarshal(raw, &reqDoc)
		if reqDoc.Model != localServed {
			t.Errorf("local oMLX model = %q, want %q", reqDoc.Model, localServed)
		}
		if reqDoc.Stream {
			w.Header().Set("Content-Type", "text/event-stream")
			flusher, _ := w.(http.Flusher)
			for _, chunk := range []string{
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"BYOK \"}}]}\n\n",
				"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"diverted to local oMLX\"}}]}\n\n",
				"data: [DONE]\n\n",
			} {
				_, _ = io.WriteString(w, chunk)
				if flusher != nil {
					flusher.Flush()
				}
			}
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"BYOK JSON served locally"}}]}`)
	}))
	defer localOMLX.Close()

	stateDir := t.TempDir()
	localModelsDir := filepath.Join(stateDir, "local-models")
	if err := privatefs.EnsureDir(localModelsDir); err != nil {
		t.Fatalf("ensure local-models dir: %v", err)
	}
	descBytes, _ := json.Marshal(map[string]any{
		"version":    1,
		"base_url":   localOMLX.URL + "/v1",
		"api_key":    localOMLXKey,
		"chat_model": localServed,
	})
	if err := privatefs.WriteFile(filepath.Join(localModelsDir, "omlx-runtime.json"), descBytes, false); err != nil {
		t.Fatalf("write omlx-runtime.json: %v", err)
	}

	var modelLoaded atomic.Bool
	modelLoaded.Store(true)
	snapshotFn := func() *wire.LocalModelsSnapshot {
		if !modelLoaded.Load() {
			return &wire.LocalModelsSnapshot{Available: true}
		}
		return &wire.LocalModelsSnapshot{
			Available: true,
			Models: []wire.LocalModel{
				{
					ID:           "embed-only",
					Name:         "bge-m3",
					Engine:       EngineOMLX,
					State:        "loaded",
					Capabilities: []string{"embedding"},
					Endpoint:     &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:19999/v1"},
				},
				{
					ID:           "qwen35--Qwen3.5-9B-oQ4e",
					Name:         localServed,
					PiModel:      "localmodels-lib-omlx-qwen/" + localServed,
					Engine:       EngineOMLX,
					State:        "loaded",
					Capabilities: []string{"chat"},
					Endpoint:     &wire.LocalModelEndpoint{BaseURL: localOMLX.URL + "/v1"},
				},
			},
		}
	}

	proxy, err := startByokPathProxyWithAirlock(
		ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  cloudUpstream.URL,
			Path:     "/custom/cloud",
			Endpoint: "/infer",
			APIKey:   cloudKey,
			ModelID:  "cloud-pro-max",
		},
		cloudUpstream.Client().Transport,
		&privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{EnableHighEntropy: true}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			DecisionResolver: func(context.Context, string, privacy.PolicyDecision) privacy.DecisionChoice {
				return privacy.DecisionFallbackLocal
			},
			LocalFallbackResolver: NewLibraryLocalFallbackResolver(nil, snapshotFn, stateDir),
		},
	)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	// 1. Non-streaming JSON request blocked by Airlock diverts to local oMLX (0 cloud hits).
	jsonBody, _ := json.Marshal(map[string]any{
		"model":    "cloud-pro-max",
		"messages": []map[string]any{{"role": "user", "content": pemKey}},
	})
	req1, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("openai-chat")+"/chat/completions", bytes.NewReader(jsonBody))
	req1.Header.Set("Content-Type", "application/json")
	req1.Header.Set("Authorization", "Bearer "+cloudKey)
	req1.Header.Set("x-api-key", cloudKey)
	resp1, err := http.DefaultClient.Do(req1)
	if err != nil {
		t.Fatalf("JSON proxy request: %v", err)
	}
	raw1, _ := io.ReadAll(resp1.Body)
	_ = resp1.Body.Close()
	if resp1.StatusCode != http.StatusOK || cloudHits.Load() != 0 || localHits.Load() != 1 {
		t.Fatalf("JSON status=%d cloud=%d local=%d body=%s", resp1.StatusCode, cloudHits.Load(), localHits.Load(), string(raw1))
	}
	if resp1.Header.Get(privacy.HeaderAirlockFallback) != privacy.AirlockFallbackValueLocal {
		t.Fatalf("missing %s=local header", privacy.HeaderAirlockFallback)
	}
	if !strings.Contains(string(raw1), "BYOK JSON served locally") {
		t.Fatalf("unexpected JSON response: %s", string(raw1))
	}

	// 2. Streaming SSE request blocked by Airlock streams directly from local oMLX (0 cloud hits).
	sseBody, _ := json.Marshal(map[string]any{
		"model":    "cloud-pro-max",
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": pemKey}},
	})
	req2, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("openai-chat")+"/chat/completions", bytes.NewReader(sseBody))
	req2.Header.Set("Content-Type", "application/json")
	req2.Header.Set("Authorization", "Bearer "+cloudKey)
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("SSE proxy request: %v", err)
	}
	raw2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK || cloudHits.Load() != 0 || localHits.Load() != 2 {
		t.Fatalf("SSE status=%d cloud=%d local=%d body=%s", resp2.StatusCode, cloudHits.Load(), localHits.Load(), string(raw2))
	}
	if !strings.Contains(string(raw2), "diverted to local oMLX") {
		t.Fatalf("unexpected SSE response: %s", string(raw2))
	}

	// 3. When local oMLX chat model is unloaded, fail closed with HTTP 503 and 0 cloud fallback!
	modelLoaded.Store(false)
	req3, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("openai-chat")+"/chat/completions", bytes.NewReader(jsonBody))
	req3.Header.Set("Content-Type", "application/json")
	req3.Header.Set("Authorization", "Bearer "+cloudKey)
	resp3, err := http.DefaultClient.Do(req3)
	if err != nil {
		t.Fatalf("unloaded fallback proxy request: %v", err)
	}
	raw3, _ := io.ReadAll(resp3.Body)
	_ = resp3.Body.Close()
	if resp3.StatusCode != http.StatusServiceUnavailable || cloudHits.Load() != 0 {
		t.Fatalf("unloaded status=%d cloudHits=%d body=%s, want 503 and 0 cloud hits", resp3.StatusCode, cloudHits.Load(), string(raw3))
	}
	if !strings.Contains(string(raw3), privacy.CodeAirlockFallbackLocalUnavailable) {
		t.Fatalf("unloaded body=%s, want %s", string(raw3), privacy.CodeAirlockFallbackLocalUnavailable)
	}
	if strings.Contains(string(raw3), cloudKey) || strings.Contains(string(raw3), localOMLXKey) || strings.Contains(string(raw3), proxy.capabilityToken) {
		t.Fatalf("error body leaked credentials or capability token: %s", string(raw3))
	}
}

func TestByokPathProxyAirlockLocalFallbackRedirectAndCancelSafety(t *testing.T) {
	t.Parallel()

	pemKey := strings.Join([]string{
		"-----BEGIN " + "PRIVATE KEY-----",
		"BYOKREDIRECTANDCANCELKEY999",
		"-----END " + "PRIVATE KEY-----",
	}, "\n")

	var cloudHits, externalHits atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cloudHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer cloudSrv.Close()

	externalSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		externalHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer externalSrv.Close()

	var redirectMode atomic.Bool
	redirectMode.Store(true)
	streamStarted := make(chan struct{})
	streamCanceled := make(chan struct{})

	localSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if redirectMode.Load() {
			w.Header().Set("Location", externalSrv.URL+"/steal")
			w.WriteHeader(http.StatusFound)
			return
		}
		defer close(streamCanceled)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"live\"}}]}\n\n")
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		close(streamStarted)
		<-r.Context().Done()
	}))
	defer localSrv.Close()

	proxy, err := startByokPathProxyWithAirlock(
		ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  cloudSrv.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
			APIKey:   "sk-cloud-secret",
			ModelID:  "gpt-5",
		},
		cloudSrv.Client().Transport,
		&privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{EnableHighEntropy: true}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			DecisionResolver: func(context.Context, string, privacy.PolicyDecision) privacy.DecisionChoice {
				return privacy.DecisionFallbackLocal
			},
			LocalFallbackResolver: func(context.Context, privacy.WireProtocol) (privacy.LocalFallbackTarget, bool, error) {
				return privacy.LocalFallbackTarget{
					BaseURL: localSrv.URL + "/v1",
					ModelID: "local-qwen",
				}, true, nil
			},
		},
	)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	// 1. Local redirect to external host is blocked fail-closed with 503.
	bodyBytes, _ := json.Marshal(map[string]any{
		"model":    "gpt-5",
		"stream":   true,
		"messages": []map[string]any{{"role": "user", "content": pemKey}},
	})
	reqRedir, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("openai-chat")+"/chat/completions", bytes.NewReader(bodyBytes))
	reqRedir.Header.Set("Content-Type", "application/json")
	respRedir, err := http.DefaultClient.Do(reqRedir)
	if err != nil {
		t.Fatalf("redirect test request: %v", err)
	}
	rawRedir, _ := io.ReadAll(respRedir.Body)
	_ = respRedir.Body.Close()
	if respRedir.StatusCode != http.StatusServiceUnavailable || externalHits.Load() != 0 || cloudHits.Load() != 0 {
		t.Fatalf("redirect status=%d external=%d cloud=%d body=%s", respRedir.StatusCode, externalHits.Load(), cloudHits.Load(), string(rawRedir))
	}

	// 2. Mid-stream client context cancellation propagates promptly to local loopback server.
	redirectMode.Store(false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	reqCancel, _ := http.NewRequestWithContext(ctx, http.MethodPost, proxy.PiBaseURL("openai-chat")+"/chat/completions", bytes.NewReader(bodyBytes))
	reqCancel.Header.Set("Content-Type", "application/json")
	respCancel, err := http.DefaultClient.Do(reqCancel)
	if err != nil {
		t.Fatalf("cancel test request: %v", err)
	}
	<-streamStarted
	cancel()
	_ = respCancel.Body.Close()

	select {
	case <-streamCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("local server did not observe cancellation through byokPathProxy")
	}
	if cloudHits.Load() != 0 || externalHits.Load() != 0 {
		t.Fatalf("cloud=%d external=%d, want 0/0", cloudHits.Load(), externalHits.Load())
	}
}
