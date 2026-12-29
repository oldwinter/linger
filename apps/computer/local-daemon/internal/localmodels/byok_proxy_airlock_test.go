package localmodels

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/privacy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestIsLocalPiProxyChecksBoundUpstream(t *testing.T) {
	t.Parallel()
	p := &byokPathProxy{
		addr: "127.0.0.1:1234", capabilityToken: strings.Repeat("a", 64),
		creds: ByokCredentials{BaseURL: "http://127.0.0.1:5678", Protocol: "openai", Path: "/v1", Endpoint: "/chat/completions"},
	}
	m := &ModelSource{byokProxies: map[string]*byokPathProxy{byokPiProviderID: p}}
	base := p.PiBaseURL(p.creds.Protocol)
	if !m.IsLocalPiProxy(base) || m.IsLocalPiProxy(base+"/another") {
		t.Fatal("must match the currently bound proxy")
	}
	p.creds.BaseURL = "https://example.test"
	if m.IsLocalPiProxy(base) {
		t.Fatal("a local proxy for a remote model is not local inference")
	}
	m.byokProxies = nil
	if m.IsLocalPiProxy(base) {
		t.Fatal("retired proxy accepted")
	}
}

func TestByokPathProxyWithAirlockReversiblyPseudonymizes(t *testing.T) {
	t.Parallel()
	var upstreamSeen string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read upstream body: %v", err)
			http.Error(w, "read error", http.StatusInternalServerError)
			return
		}
		upstreamSeen = string(body)

		// Extract the pseudonym placeholder the cloud model saw and echo it back.
		var req map[string]any
		_ = json.Unmarshal(body, &req)
		reply := "Acknowledged request"
		if msgs, ok := req["messages"].([]any); ok && len(msgs) > 0 {
			if m, ok := msgs[0].(map[string]any); ok {
				if content, ok := m["content"].(string); ok {
					reply = "Echo: " + content
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"role": "assistant", "content": reply}},
			},
		})
	}))
	defer upstream.Close()

	vault := privacy.NewVault(privacy.VaultConfig{})
	detector := privacy.NewHybridDetector(privacy.DetectorConfig{
		EnableHighEntropy: false,
		Glossary: []privacy.GlossaryEntry{
			{Term: "Project Orion", Category: privacy.CategoryCustomTerm},
		},
	})
	policy := privacy.NewPolicyEngine(privacy.DefaultPolicyConfig())

	proxy, err := startByokPathProxyWithAirlock(
		ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  upstream.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
		},
		upstream.Client().Transport,
		&privacy.AirlockConfig{
			Detector: detector,
			Policy:   policy,
			Vault:    vault,
		},
	)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	payload := `{"model":"cloud-smart","messages":[{"role":"user","content":"Email alice@corp.example about Project Orion"}]}`
	req, err := http.NewRequest(http.MethodPost, proxy.PiBaseURL("openai-chat")+"/chat/completions", bytes.NewBufferString(payload))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(privacy.HeaderSessionID, "sess-byok-airlock-1")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("proxy request: %v", err)
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, string(rawResp))
	}
	if strings.Contains(upstreamSeen, "alice@corp.example") || strings.Contains(upstreamSeen, "Project Orion") {
		t.Fatalf("upstream saw unredacted PII/term: %s", upstreamSeen)
	}
	if !strings.Contains(string(rawResp), "alice@corp.example") || !strings.Contains(string(rawResp), "Project Orion") {
		t.Fatalf("client response was not rehydrated: %s", string(rawResp))
	}
	// Spoofed client session header must be ignored in favor of the proxy-controlled session key.
	if vault.HasSession("sess-byok-airlock-1") {
		t.Fatalf("byokPathProxy trusted client-supplied X-Linger-Privacy-Session header")
	}
}

func TestByokPathProxyCapabilityTokenSecurityAndZeroLeakage(t *testing.T) {
	t.Parallel()
	var upstreamURLSeen, upstreamPathSeen string
	var upstreamHeaders http.Header
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamURLSeen = r.URL.String()
		upstreamPathSeen = r.URL.Path
		upstreamHeaders = r.Header.Clone()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"ok {{EMAIL_1}}"}}]}`)
	}))
	defer upstream.Close()

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&logBuf, nil))
	auditStore := privacy.NewAuditStore(20)

	proxy, err := startByokPathProxyWithAirlock(
		ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  upstream.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
		},
		upstream.Client().Transport,
		&privacy.AirlockConfig{
			Detector:  privacy.NewHybridDetector(privacy.DetectorConfig{}),
			Policy:    privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:     privacy.NewVault(privacy.VaultConfig{}),
			AuditSink: auditStore,
			Logger:    logger,
		},
	)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	token := proxy.capabilityToken
	if len(token) != 64 {
		t.Fatalf("expected 64-hex-char 256-bit capability token, got len=%d", len(token))
	}

	// 1. GatewayURL MUST remain secret-free; PiBaseURL MUST carry the capability prefix.
	gwURL := proxy.GatewayURL()
	if strings.Contains(gwURL, token) || strings.Contains(gwURL, "/p/") {
		t.Fatalf("GatewayURL leaked capability token or prefix: %q", gwURL)
	}
	piOpenAI := proxy.PiBaseURL("openai-chat")
	if piOpenAI != gwURL+"/p/"+token+"/v1" {
		t.Fatalf("PiBaseURL(openai-chat) = %q, want %q", piOpenAI, gwURL+"/p/"+token+"/v1")
	}
	piAnthropic := proxy.PiBaseURL("anthropic")
	if piAnthropic != gwURL+"/p/"+token {
		t.Fatalf("PiBaseURL(anthropic) = %q, want %q", piAnthropic, gwURL+"/p/"+token)
	}

	// 2. Missing, empty, or wrong capability token returns 401 without echoing expected token.
	for _, badPath := range []string{
		"/v1/chat/completions",
		"/p//v1/chat/completions",
		"/p/" + strings.Repeat("0", 64) + "/v1/chat/completions",
		"/p/short/v1/chat/completions",
	} {
		req, _ := http.NewRequest(http.MethodPost, gwURL+badPath, strings.NewReader(`{"messages":[]}`))
		req.Header.Set("Content-Type", "application/json")
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("request %s: %v", badPath, doErr)
		}
		errBody, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("bad path %q status = %d, want 401", badPath, resp.StatusCode)
		}
		if strings.Contains(string(errBody), token) {
			t.Fatalf("401 body for %q leaked expected capability token", badPath)
		}
	}

	// 3. Valid capability-authenticated request succeeds and NEVER leaks token to upstream, audit, or logs.
	req, _ := http.NewRequest(http.MethodPost, piOpenAI+"/chat/completions", strings.NewReader(`{"model":"gpt-5","messages":[{"role":"user","content":"Email dev@secret.internal"}]}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("valid proxy request: %v", err)
	}
	bodyBytes, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("valid proxy request status = %d body=%s", resp.StatusCode, string(bodyBytes))
	}
	if strings.Contains(upstreamURLSeen, token) || strings.Contains(upstreamPathSeen, token) {
		t.Fatalf("upstream request URL leaked capability token: url=%q path=%q", upstreamURLSeen, upstreamPathSeen)
	}
	for k, vals := range upstreamHeaders {
		for _, v := range vals {
			if strings.Contains(v, token) {
				t.Fatalf("upstream header %s leaked capability token", k)
			}
		}
	}
	records := auditStore.Recent(10)
	if len(records) != 1 {
		t.Fatalf("expected 1 audit record, got %d", len(records))
	}
	auditJSON, _ := json.Marshal(records)
	if strings.Contains(string(auditJSON), token) || strings.Contains(string(auditJSON), "/p/") {
		t.Fatalf("audit record leaked capability token: %s", string(auditJSON))
	}
	if records[0].Endpoint != "/v1/chat/completions" {
		t.Fatalf("audit endpoint = %q, want /v1/chat/completions", records[0].Endpoint)
	}
	if strings.Contains(logBuf.String(), token) || strings.Contains(logBuf.String(), "/p/") {
		t.Fatalf("slog output leaked capability token: %s", logBuf.String())
	}
}

func TestByokPathProxyAirlockCannotBypassCustomPathOrCountTokens(t *testing.T) {
	t.Parallel()
	pemKey := strings.Join([]string{
		"-----BEGIN " + "PRIVATE KEY-----",
		"CUSTOMBYOKSECRETKEY1234",
		"-----END " + "PRIVATE KEY-----",
	}, "\n")

	t.Run("custom non-standard BYOK path (/custom/ai/infer) enforces Airlock", func(t *testing.T) {
		var upstreamCalls int
		var upstreamPath, upstreamBody string
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamCalls++
			upstreamPath = r.URL.Path
			raw, _ := io.ReadAll(r.Body)
			upstreamBody = string(raw)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"Done for {{EMAIL_1}} and {{CUSTOM_TERM_1}}"}}]}`)
		}))
		defer upstream.Close()

		proxy, err := startByokPathProxyWithAirlock(
			ByokCredentials{
				Protocol: "openai-chat",
				BaseURL:  upstream.URL,
				Path:     "/custom/ai",
				Endpoint: "/infer",
			},
			upstream.Client().Transport,
			&privacy.AirlockConfig{
				Detector: privacy.NewHybridDetector(privacy.DetectorConfig{
					Glossary: []privacy.GlossaryEntry{{Term: "Project Zephyr", Category: privacy.CategoryCustomTerm}},
				}),
				Policy: privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
				Vault:  privacy.NewVault(privacy.VaultConfig{}),
				Logger: slog.New(slog.NewJSONHandler(io.Discard, nil)),
			},
		)
		if err != nil {
			t.Fatalf("startByokPathProxyWithAirlock: %v", err)
		}
		defer proxy.Close()

		// PII must be pseudonymized before hitting /custom/ai/infer and rehydrated on return.
		req, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("openai-chat")+"/chat/completions", strings.NewReader(`{"model":"m","messages":[{"role":"user","content":"Email cto@zephyr.internal about Project Zephyr"}]}`))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("custom path request: %v", err)
		}
		respBytes, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || upstreamPath != "/custom/ai/infer" {
			t.Fatalf("status=%d upstreamPath=%q body=%s", resp.StatusCode, upstreamPath, string(respBytes))
		}
		if strings.Contains(upstreamBody, "cto@zephyr.internal") || strings.Contains(upstreamBody, "Project Zephyr") {
			t.Fatalf("custom path bypassed Airlock and leaked PII upstream: %s", upstreamBody)
		}
		if !strings.Contains(string(respBytes), "cto@zephyr.internal") || !strings.Contains(string(respBytes), "Project Zephyr") {
			t.Fatalf("custom path response was not rehydrated: %s", string(respBytes))
		}

		// Critical finding (PRIVATE_KEY) must block before hitting /custom/ai/infer.
		callsBefore := upstreamCalls
		blockPayload, _ := json.Marshal(map[string]any{
			"model":    "m",
			"messages": []map[string]any{{"role": "user", "content": pemKey}},
		})
		blockReq, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("openai-chat")+"/chat/completions", bytes.NewReader(blockPayload))
		blockReq.Header.Set("Content-Type", "application/json")
		blockResp, err := http.DefaultClient.Do(blockReq)
		if err != nil {
			t.Fatalf("custom path block request: %v", err)
		}
		_ = blockResp.Body.Close()
		if blockResp.StatusCode != http.StatusForbidden || upstreamCalls != callsBefore {
			t.Fatalf("custom path private key status=%d calls=%d->%d, want 403 and 0 upstream calls", blockResp.StatusCode, callsBefore, upstreamCalls)
		}
	})

	t.Run("Anthropic /v1/messages/count_tokens enforces Airlock", func(t *testing.T) {
		var upstreamCalls int
		var upstreamPath, upstreamBody string
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamCalls++
			upstreamPath = r.URL.Path
			raw, _ := io.ReadAll(r.Body)
			upstreamBody = string(raw)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"input_tokens":128}`)
		}))
		defer upstream.Close()

		proxy, err := startByokPathProxyWithAirlock(
			ByokCredentials{
				Protocol: "anthropic",
				BaseURL:  upstream.URL,
				Path:     "/custom-anthropic",
				Endpoint: "/messages",
			},
			upstream.Client().Transport,
			&privacy.AirlockConfig{
				Detector: privacy.NewHybridDetector(privacy.DetectorConfig{}),
				Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
				Vault:    privacy.NewVault(privacy.VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			},
		)
		if err != nil {
			t.Fatalf("startByokPathProxyWithAirlock: %v", err)
		}
		defer proxy.Close()

		req, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("anthropic")+"/v1/messages/count_tokens", strings.NewReader(`{"model":"claude-sonnet-4-5","system":"Mail founder@secret.example","messages":[{"role":"user","content":"Call +1 (415) 555-0199"}]}`))
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("count_tokens request: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || upstreamPath != "/custom-anthropic/messages/count_tokens" {
			t.Fatalf("count_tokens status=%d upstreamPath=%q", resp.StatusCode, upstreamPath)
		}
		if strings.Contains(upstreamBody, "founder@secret.example") || strings.Contains(upstreamBody, "555-0199") {
			t.Fatalf("count_tokens bypassed Airlock and leaked PII upstream: %s", upstreamBody)
		}

		callsBefore := upstreamCalls
		blockPayload, _ := json.Marshal(map[string]any{
			"model":    "claude-sonnet-4-5",
			"messages": []map[string]any{{"role": "user", "content": pemKey}},
		})
		blockReq, _ := http.NewRequest(http.MethodPost, proxy.PiBaseURL("anthropic")+"/v1/messages/count_tokens", bytes.NewReader(blockPayload))
		blockReq.Header.Set("Content-Type", "application/json")
		blockResp, err := http.DefaultClient.Do(blockReq)
		if err != nil {
			t.Fatalf("count_tokens block request: %v", err)
		}
		_ = blockResp.Body.Close()
		if blockResp.StatusCode != http.StatusForbidden || upstreamCalls != callsBefore {
			t.Fatalf("count_tokens private key status=%d calls=%d->%d, want 403 and 0 upstream calls", blockResp.StatusCode, callsBefore, upstreamCalls)
		}
	})
}

type stubAirlockProvider struct {
	active atomic.Bool
	cfg    *privacy.AirlockConfig
}

func (s *stubAirlockProvider) AirlockConfig() *privacy.AirlockConfig { return s.cfg }
func (s *stubAirlockProvider) AirlockActive() bool                   { return s.active.Load() }

func TestModelSourceRoutesDirectByokThroughAirlockAndReconcilesToggle(t *testing.T) {
	t.Parallel()
	var upstreamSeen string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		upstreamSeen = string(raw)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"Ack {{EMAIL_1}}"}}]}`)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-direct-byok",
		ModelID:       "gpt-5",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if _, _, direct := DirectPiByokTarget(creds); !direct {
		t.Fatal("test fixture must be a direct=true standard BYOK endpoint")
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": "localmodels-byok/gpt-5",
		"model_label":   "gpt-5",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
	})

	provider := &stubAirlockProvider{
		cfg: &privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		},
	}
	provider.active.Store(true)

	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
		Airlock:        provider,
	})
	defer ms.Close()

	// 1. Airlock active -> standard direct=true BYOK MUST route through loopback Airlock proxy.
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway(airlock=on): %v", err)
	}
	overlayOn := ReadOverlay(stateDir)
	if overlayOn == nil || !strings.HasPrefix(overlayOn.GatewayURL, "http://127.0.0.1:") || strings.Contains(overlayOn.GatewayURL, "/p/") {
		t.Fatalf("expected secret-free loopback GatewayURL, got %+v", overlayOn)
	}
	modelsOn := readManagedPiModels(ManagedPiDir(stateDir))
	entryOn := modelsOn[byokPiProviderID]
	if !strings.HasPrefix(entryOn.BaseURL, overlayOn.GatewayURL+"/p/") || !strings.HasSuffix(entryOn.BaseURL, "/v1") {
		t.Fatalf("expected capability-prefixed Pi BaseURL, got %q", entryOn.BaseURL)
	}

	req, _ := http.NewRequest(http.MethodPost, entryOn.BaseURL+"/chat/completions", strings.NewReader(`{"model":"gpt-5","messages":[{"role":"user","content":"Send to alice@direct.example"}]}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("airlock proxy request: %v", err)
	}
	respBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status=%d body=%s", resp.StatusCode, string(respBody))
	}
	if strings.Contains(upstreamSeen, "alice@direct.example") {
		t.Fatalf("direct=true BYOK leaked PII upstream: %s", upstreamSeen)
	}
	if !strings.Contains(string(respBody), "alice@direct.example") {
		t.Fatalf("response did not rehydrate email: %s", string(respBody))
	}

	// 2. Airlock toggled off -> restores direct upstream URL and stops proxy.
	provider.active.Store(false)
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway(airlock=off): %v", err)
	}
	overlayOff := ReadOverlay(stateDir)
	if overlayOff == nil || overlayOff.GatewayURL != "" {
		t.Fatalf("expected empty GatewayURL when Airlock off, got %+v", overlayOff)
	}
	modelsOff := readManagedPiModels(ManagedPiDir(stateDir))
	if got := modelsOff[byokPiProviderID].BaseURL; got != upstream.URL+"/v1" {
		t.Fatalf("expected direct upstream BaseURL %q when Airlock off, got %q", upstream.URL+"/v1", got)
	}

	// 3. Airlock toggled back on -> restarts proxy with a fresh capability token.
	provider.active.Store(true)
	if err := ms.EnsureGateway(t.Context(), "pi"); err != nil {
		t.Fatalf("EnsureGateway(airlock=on again): %v", err)
	}
	modelsOnAgain := readManagedPiModels(ManagedPiDir(stateDir))
	if modelsOnAgain[byokPiProviderID].BaseURL == entryOn.BaseURL {
		t.Fatalf("expected fresh capability token on proxy restart")
	}
}

func TestByokPathProxyRejectsNonPostInferenceAndStripsModelsQuery(t *testing.T) {
	t.Parallel()
	var upstreamCalls atomic.Int32
	var lastModelsQuery atomic.Value
	lastModelsQuery.Store("")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		if r.URL.Path == "/v1/models" {
			lastModelsQuery.Store(r.URL.RawQuery)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[{"id":"gpt-5"}]}`)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer upstream.Close()

	proxy, err := startByokPathProxyWithAirlock(
		ByokCredentials{
			Protocol: "openai-chat",
			BaseURL:  upstream.URL,
			Path:     "/v1",
			Endpoint: "/chat/completions",
		},
		upstream.Client().Transport,
		&privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		},
	)
	if err != nil {
		t.Fatalf("startByokPathProxyWithAirlock: %v", err)
	}
	defer proxy.Close()

	capRoot := proxy.GatewayURL() + "/p/" + proxy.capabilityToken
	inferencePaths := []string{
		"/v1/chat/completions",
		"/chat/completions",
		"/v1/responses",
		"/responses",
		"/v1/messages",
		"/messages",
		"/v1/messages/count_tokens",
		"/messages/count_tokens",
	}
	disallowedMethods := []string{http.MethodGet, http.MethodHead, http.MethodOptions, http.MethodDelete}
	for _, route := range inferencePaths {
		for _, method := range disallowedMethods {
			req, reqErr := http.NewRequest(method, capRoot+route+"?leaked=AKIAIOSFODNN7EXAMPLE", nil)
			if reqErr != nil {
				t.Fatalf("new request %s %s: %v", method, route, reqErr)
			}
			resp, doErr := http.DefaultClient.Do(req)
			if doErr != nil {
				t.Fatalf("%s %s: %v", method, route, doErr)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusMethodNotAllowed {
				t.Fatalf("%s %s status = %d, want 405", method, route, resp.StatusCode)
			}
		}
	}
	if got := upstreamCalls.Load(); got != 0 {
		t.Fatalf("non-POST inference requests reached upstream %d times, want 0", got)
	}

	// /v1/models and /models reject non-GET/HEAD methods without hitting upstream.
	for _, route := range []string{"/v1/models", "/models"} {
		for _, method := range []string{http.MethodPost, http.MethodOptions, http.MethodDelete} {
			req, reqErr := http.NewRequest(method, capRoot+route+"?leaked=AKIAIOSFODNN7EXAMPLE", nil)
			if reqErr != nil {
				t.Fatalf("new request %s %s: %v", method, route, reqErr)
			}
			resp, doErr := http.DefaultClient.Do(req)
			if doErr != nil {
				t.Fatalf("%s %s: %v", method, route, doErr)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusMethodNotAllowed {
				t.Fatalf("%s %s status = %d, want 405", method, route, resp.StatusCode)
			}
		}
	}
	if got := upstreamCalls.Load(); got != 0 {
		t.Fatalf("disallowed /models requests reached upstream %d times, want 0", got)
	}

	// GET and HEAD on /v1/models succeed but strip client query strings before reaching upstream.
	for _, method := range []string{http.MethodGet, http.MethodHead} {
		lastModelsQuery.Store("sentinel")
		req, reqErr := http.NewRequest(method, capRoot+"/v1/models?leaked=AKIAIOSFODNN7EXAMPLE", nil)
		if reqErr != nil {
			t.Fatalf("new request %s /v1/models: %v", method, reqErr)
		}
		resp, doErr := http.DefaultClient.Do(req)
		if doErr != nil {
			t.Fatalf("%s /v1/models: %v", method, doErr)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s /v1/models status = %d, want 200", method, resp.StatusCode)
		}
		if got := lastModelsQuery.Load().(string); got != "" {
			t.Fatalf("%s /v1/models leaked query string upstream: %q", method, got)
		}
	}
}

func TestByokPathProxyStripsInferenceQueryAndWhitelistsAnthropicBeta(t *testing.T) {
	t.Parallel()
	dummySecret := "AKIA" + "0000TESTFAKE9999"

	var lastQuery atomic.Value
	lastQuery.Store("unset")
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastQuery.Store(r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"ok"}}],"content":[{"type":"text","text":"ok"}],"output_text":"ok"}`)
	}))
	defer upstream.Close()

	newProxy := func(t *testing.T, protocol, endpoint string) *byokPathProxy {
		t.Helper()
		proxy, err := startByokPathProxyWithAirlock(
			ByokCredentials{
				Protocol: protocol,
				BaseURL:  upstream.URL,
				Path:     "/v1",
				Endpoint: endpoint,
			},
			upstream.Client().Transport,
			&privacy.AirlockConfig{
				Detector: privacy.NewHybridDetector(privacy.DetectorConfig{EnableHighEntropy: true}),
				Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
				Vault:    privacy.NewVault(privacy.VaultConfig{}),
				Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
			},
		)
		if err != nil {
			t.Fatalf("startByokPathProxyWithAirlock(%s): %v", protocol, err)
		}
		t.Cleanup(proxy.Close)
		return proxy
	}

	cases := []struct {
		name      string
		protocol  string
		endpoint  string
		route     string
		rawQuery  string
		body      string
		wantQuery string
	}{
		{
			name:      "openai chat strips leaked secret query",
			protocol:  "openai-chat",
			endpoint:  "/chat/completions",
			route:     "/v1/chat/completions",
			rawQuery:  "leaked=" + dummySecret,
			body:      `{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`,
			wantQuery: "",
		},
		{
			name:      "openai chat drops beta flag and secret query",
			protocol:  "openai-chat",
			endpoint:  "/chat/completions",
			route:     "/chat/completions",
			rawQuery:  "beta=true&leaked=" + dummySecret,
			body:      `{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`,
			wantQuery: "",
		},
		{
			name:      "openai responses strips leaked secret query",
			protocol:  "openai-responses",
			endpoint:  "/responses",
			route:     "/v1/responses",
			rawQuery:  "leaked=" + dummySecret,
			body:      `{"model":"gpt-5","input":"hello"}`,
			wantQuery: "",
		},
		{
			name:      "anthropic messages keeps exact beta=true and drops leaked secret",
			protocol:  "anthropic",
			endpoint:  "/messages",
			route:     "/v1/messages",
			rawQuery:  "beta=true&leaked=" + dummySecret,
			body:      `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hello"}]}`,
			wantQuery: "beta=true",
		},
		{
			name:      "anthropic count_tokens keeps exact beta=true and drops leaked secret",
			protocol:  "anthropic",
			endpoint:  "/messages",
			route:     "/v1/messages/count_tokens",
			rawQuery:  "leaked=" + dummySecret + "&beta=true",
			body:      `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hello"}]}`,
			wantQuery: "beta=true",
		},
		{
			name:      "anthropic messages drops non-true beta and duplicate beta",
			protocol:  "anthropic",
			endpoint:  "/messages",
			route:     "/messages",
			rawQuery:  "beta=true&beta=" + dummySecret,
			body:      `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hello"}]}`,
			wantQuery: "",
		},
		{
			name:      "anthropic messages fails closed on malformed query",
			protocol:  "anthropic",
			endpoint:  "/messages",
			route:     "/v1/messages",
			rawQuery:  "beta=true&bad=%ZZ&leaked=" + dummySecret,
			body:      `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hello"}]}`,
			wantQuery: "",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			proxy := newProxy(t, tc.protocol, tc.endpoint)
			lastQuery.Store("sentinel")
			reqURL := proxy.GatewayURL() + "/p/" + proxy.capabilityToken + tc.route + "?" + tc.rawQuery
			req, err := http.NewRequest(http.MethodPost, reqURL, strings.NewReader(tc.body))
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("do request: %v", err)
			}
			respBody, _ := io.ReadAll(resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, want 200 (body=%s)", resp.StatusCode, string(respBody))
			}
			got := lastQuery.Load().(string)
			if got != tc.wantQuery {
				t.Fatalf("upstream RawQuery = %q, want %q", got, tc.wantQuery)
			}
			if strings.Contains(got, dummySecret) {
				t.Fatalf("dummy secret leaked into upstream query: %q", got)
			}
		})
	}
}

func TestAirlockConcurrentByokAndSelfHostedProxiesDoNotEvictEachOther(t *testing.T) {
	t.Parallel()

	byokStarted := make(chan struct{}, 1)
	releaseByok := make(chan struct{})
	byokUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"byok-part-1\"}}]}\n\n")
		if ok {
			flusher.Flush()
		}
		select {
		case byokStarted <- struct{}{}:
		default:
		}
		<-releaseByok
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"byok-part-2\"}}]}\n\ndata: [DONE]\n\n")
		if ok {
			flusher.Flush()
		}
	}))
	defer byokUpstream.Close()

	hostedStarted := make(chan struct{}, 1)
	releaseHosted := make(chan struct{})
	hostedUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, ok := w.(http.Flusher)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hosted-part-1\"}}]}\n\n")
		if ok {
			flusher.Flush()
		}
		select {
		case hostedStarted <- struct{}{}:
		default:
		}
		<-releaseHosted
		_, _ = io.WriteString(w, "data: {\"choices\":[{\"delta\":{\"content\":\"hosted-part-2\"}}]}\n\ndata: [DONE]\n\n")
		if ok {
			flusher.Flush()
		}
	}))
	defer hostedUpstream.Close()

	stateDir := t.TempDir()
	byokCreds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       byokUpstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-byok-concurrent",
		ModelID:       "gpt-5",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	hostedCreds := ByokCredentials{
		selfHosted:    true,
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       hostedUpstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-hosted-concurrent",
		ModelID:       "qwen3-coder",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, byokCreds); err != nil {
		t.Fatal(err)
	}
	if err := SaveByokCredentials(stateDir, hostedCreds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": byokCreds.selector(),
		"model_label":   "gpt-5",
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
	})

	airlock := &stubAirlockProvider{
		cfg: &privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		},
	}
	airlock.active.Store(true)

	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     byokUpstream.Client(),
		Airlock:        airlock,
	})
	defer ms.Close()

	if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokCreds.selector()); err != nil {
		t.Fatalf("EnsureGatewayForModel(byok): %v", err)
	}
	byokBaseURL := readManagedPiModels(ManagedPiDir(stateDir))[byokCreds.providerID()].BaseURL
	if !strings.Contains(byokBaseURL, "/p/") {
		t.Fatalf("expected Airlock proxy URL for BYOK, got %q", byokBaseURL)
	}

	type streamResult struct {
		status int
		body   string
		err    error
	}
	startStream := func(baseURL, model string) <-chan streamResult {
		ch := make(chan streamResult, 1)
		go func() {
			req, err := http.NewRequestWithContext(
				t.Context(),
				http.MethodPost,
				baseURL+"/chat/completions",
				strings.NewReader(`{"model":"`+model+`","stream":true,"messages":[{"role":"user","content":"hello"}]}`),
			)
			if err != nil {
				ch <- streamResult{err: err}
				return
			}
			req.Header.Set("Content-Type", "application/json")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				ch <- streamResult{err: err}
				return
			}
			defer func() { _ = resp.Body.Close() }()
			raw, readErr := io.ReadAll(resp.Body)
			ch <- streamResult{status: resp.StatusCode, body: string(raw), err: readErr}
		}()
		return ch
	}

	byokResCh := startStream(byokBaseURL, byokCreds.ModelID)
	select {
	case <-byokStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for BYOK stream to start")
	}

	// Starting the self-hosted Airlock proxy while BYOK is streaming must allocate
	// an independent slot and never close or evict the BYOK proxy.
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", hostedCreds.selector()); err != nil {
		close(releaseByok)
		t.Fatalf("EnsureGatewayForModel(hosted): %v", err)
	}
	hostedBaseURL := readManagedPiModels(ManagedPiDir(stateDir))[hostedCreds.providerID()].BaseURL
	if !strings.Contains(hostedBaseURL, "/p/") || hostedBaseURL == byokBaseURL {
		close(releaseByok)
		t.Fatalf("expected distinct Airlock proxy URL for self-hosted, got hosted=%q byok=%q", hostedBaseURL, byokBaseURL)
	}
	if !ms.IsLocalPiProxy(byokBaseURL) || !ms.IsLocalPiProxy(hostedBaseURL) {
		close(releaseByok)
		t.Fatalf("expected both loopback proxies recognized by IsLocalPiProxy")
	}

	hostedResCh := startStream(hostedBaseURL, hostedCreds.ModelID)
	select {
	case <-hostedStarted:
	case <-time.After(3 * time.Second):
		close(releaseByok)
		t.Fatal("timed out waiting for self-hosted stream to start")
	}

	// Re-verifying BYOK while self-hosted is streaming must not evict self-hosted either.
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", byokCreds.selector()); err != nil {
		close(releaseByok)
		close(releaseHosted)
		t.Fatalf("EnsureGatewayForModel(byok repeat): %v", err)
	}

	close(releaseByok)
	close(releaseHosted)

	byokRes := <-byokResCh
	if byokRes.err != nil || byokRes.status != http.StatusOK || !strings.Contains(byokRes.body, "byok-part-2") {
		t.Fatalf("BYOK stream interrupted: status=%d err=%v body=%q", byokRes.status, byokRes.err, byokRes.body)
	}
	hostedRes := <-hostedResCh
	if hostedRes.err != nil || hostedRes.status != http.StatusOK || !strings.Contains(hostedRes.body, "hosted-part-2") {
		t.Fatalf("self-hosted stream interrupted: status=%d err=%v body=%q", hostedRes.status, hostedRes.err, hostedRes.body)
	}
}

func TestEnsureGatewayForModelRacingCloseLeaksNoProxy(t *testing.T) {
	t.Parallel()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	creds := ByokCredentials{
		selfHosted:    true,
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-hosted-race",
		ModelID:       "qwen3-race",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "subscription",
		"runtime":       "claude",
		"runtime_model": "claude-sonnet-4-5",
		"gateway_url":   nil,
		"environment":   map[string]string{},
	})

	airlock := &stubAirlockProvider{
		cfg: &privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		},
	}
	airlock.active.Store(true)

	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
		Airlock:        airlock,
	})

	// First ensure a live proxy so we also verify Close tears down existing
	// listeners while a concurrent Ensure is stalled before acquiring m.mu.
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", creds.selector()); err != nil {
		ms.Close()
		t.Fatalf("initial EnsureGatewayForModel: %v", err)
	}
	firstURL := readManagedPiModels(ManagedPiDir(stateDir))[creds.providerID()].BaseURL
	parsedFirst, err := url.Parse(firstURL)
	if err != nil || parsedFirst.Host == "" {
		ms.Close()
		t.Fatalf("invalid proxy url %q: %v", firstURL, err)
	}

	// Mutate saved credentials so the next EnsureGatewayForModel passes the
	// unlocked fast path and blocks in ms.waiting right before m.mu.Lock().
	creds.ModelID = "qwen3-race-v2"
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		ms.Close()
		t.Fatal(err)
	}

	reachedWaiting := make(chan struct{})
	releaseWaiting := make(chan struct{})
	ms.waiting = func() {
		close(reachedWaiting)
		<-releaseWaiting
	}

	ensureDone := make(chan error, 1)
	go func() {
		ensureDone <- ms.EnsureGatewayForModel(t.Context(), "pi", creds.selector())
	}()

	<-reachedWaiting
	ms.Close()
	close(releaseWaiting)

	if err := <-ensureDone; err == nil {
		t.Fatal("expected EnsureGatewayForModel racing Close to fail closed, got nil")
	}
	ms.mu.Lock()
	closed := ms.closed
	proxyCount := len(ms.byokProxies)
	ms.mu.Unlock()
	if !closed || proxyCount != 0 {
		t.Fatalf("after Close race: closed=%v proxyCount=%d, want true / 0", closed, proxyCount)
	}
	if ms.hasDirectByokProxy.Load() || ms.hasHostedByokProxy.Load() {
		t.Fatal("expected proxy presence flags cleared after Close")
	}
	if conn, dialErr := net.DialTimeout("tcp", parsedFirst.Host, 200*time.Millisecond); dialErr == nil {
		_ = conn.Close()
		t.Fatalf("proxy listener %s still accepted TCP connection after Close", parsedFirst.Host)
	}
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", creds.selector()); err == nil {
		t.Fatal("expected post-Close EnsureGatewayForModel fast path to return error")
	}
}

func TestSubscriptionPrimaryWithSecondarySelfHostedAirlockCatalogAndFallback(t *testing.T) {
	t.Parallel()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	stateDir := t.TempDir()
	hostedCreds := ByokCredentials{
		selfHosted:    true,
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-hosted-sub",
		ModelID:       "qwen3-32b-airlock",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, hostedCreds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "subscription",
		"runtime":       "claude",
		"runtime_model": "claude-sonnet-4-5",
		"gateway_url":   nil,
		"environment":   map[string]string{},
	})

	airlock := &stubAirlockProvider{
		cfg: &privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		},
	}
	airlock.active.Store(true)

	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
		Airlock:        airlock,
	})
	defer ms.Close()

	// Materialize the secondary self-hosted Airlock endpoint while primary
	// source remains subscription (overlay.GatewayURL == "").
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", hostedCreds.selector()); err != nil {
		t.Fatalf("EnsureGatewayForModel(hosted): %v", err)
	}
	// Refresh external gateway with setDefault=false; hosted provider must stay intact.
	if _, written, err := SyncExternalGatewayPiProfile(stateDir, "", []ExternalGatewayModel{{
		ID:            "anthropic/claude-sonnet-4-5",
		DisplayName:   "Claude Sonnet 4.5",
		ContextWindow: 200000,
	}}, "http://127.0.0.1:41234/v1", "", false, ""); err != nil || written != 1 {
		t.Fatalf("SyncExternalGatewayPiProfile: written=%d err=%v", written, err)
	}

	overlay := ReadOverlay(stateDir)
	if overlay == nil || overlay.Mode != "subscription" || overlay.GatewayURL != "" {
		t.Fatalf("expected subscription primary overlay with empty GatewayURL, got %+v", overlay)
	}

	// 1. Direct ManagedPiCatalogModels discovery must include the live secondary
	//    self-hosted Airlock model even though primary overlay.GatewayURL is "".
	managed := ManagedPiCatalogModels(stateDir, overlay)
	hasManaged := false
	for _, m := range managed {
		if m.ID == hostedCreds.selector() {
			hasManaged = true
		}
	}
	if !hasManaged {
		t.Fatalf("ManagedPiCatalogModels dropped secondary self-hosted Airlock model %q; got %+v", hostedCreds.selector(), managed)
	}

	// 2. Fallback discovery via PiCatalog.MergeWithContext(managedProbe=false)
	//    must also surface the secondary self-hosted Airlock model.
	piCat := NewPiCatalog(t.TempDir())
	merged := piCat.MergeWithContext(
		[]provider.RuntimeDiagnostic{{Type: "pi", Status: "authentication_required"}},
		overlay,
		nil,
		nil,
		stateDir,
		nil,
		false,
	)
	hasMerged := false
	for _, m := range merged[0].Models {
		if m.ID == hostedCreds.selector() {
			hasMerged = true
		}
	}
	if !hasMerged {
		t.Fatalf("PiCatalog.MergeWithContext fallback discovery dropped secondary self-hosted Airlock model %q; got %+v", hostedCreds.selector(), merged[0].Models)
	}

	// 3. Once the secondary proxy closes, stale loopback entries must not be
	//    advertised.
	ms.Close()
	for _, m := range ManagedPiCatalogModels(stateDir, overlay) {
		if m.ID == hostedCreds.selector() {
			t.Fatalf("closed secondary self-hosted Airlock proxy %q must not remain in ManagedPiCatalogModels", m.ID)
		}
	}
}

func TestAirlockProxyCloseUnderGOMAXPROCS1ClosesSocketAndAllowsRebind(t *testing.T) {
	// Intentionally non-parallel because it temporarily pins GOMAXPROCS(1).
	prev := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(prev)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	airlock := &stubAirlockProvider{
		cfg: &privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		},
	}
	airlock.active.Store(true)

	for i := range 10 {
		stateDir := t.TempDir()
		creds := ByokCredentials{
			Schema:        byokCredentialsSchema,
			Protocol:      "openai-chat",
			BaseURL:       upstream.URL,
			Path:          "/v1",
			Endpoint:      "/chat/completions",
			APIKey:        "sk-gomaxprocs1",
			ModelID:       "gpt-4o-mini",
			ContextWindow: 128000,
			KeySaved:      true,
		}
		if err := SaveByokCredentials(stateDir, creds); err != nil {
			t.Fatal(err)
		}
		writeModelSourceJSON(t, stateDir, map[string]any{
			"schema":        modelSourceSchema,
			"mode":          "byok",
			"runtime":       "pi",
			"runtime_model": creds.selector(),
			"gateway_url":   nil,
			"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
		})

		ms := NewModelSource(ModelSourceOptions{
			StateDirectory: stateDir,
			HTTPClient:     upstream.Client(),
			Airlock:        airlock,
		})
		if err := ms.EnsureGatewayForModel(t.Context(), "pi", creds.selector()); err != nil {
			ms.Close()
			t.Fatalf("iter %d EnsureGatewayForModel: %v", i, err)
		}
		proxyBase := readManagedPiModels(ManagedPiDir(stateDir))[creds.providerID()].BaseURL
		parsed, err := url.Parse(proxyBase)
		if err != nil || parsed.Host == "" {
			ms.Close()
			t.Fatalf("iter %d invalid proxy URL %q: %v", i, proxyBase, err)
		}

		// Close must synchronously close the listening socket and join Serve
		// even with GOMAXPROCS=1 so immediate dials fail and rebinds succeed.
		ms.Close()

		if conn, dialErr := net.DialTimeout("tcp4", parsed.Host, 200*time.Millisecond); dialErr == nil {
			_ = conn.Close()
			t.Fatalf("iter %d: immediate TCP connect to %s succeeded after Close under GOMAXPROCS=1", i, parsed.Host)
		}
		ln, listenErr := net.Listen("tcp4", parsed.Host)
		if listenErr != nil {
			t.Fatalf("iter %d: immediate port rebind on %s failed after Close under GOMAXPROCS=1: %v", i, parsed.Host, listenErr)
		}
		_ = ln.Close()
	}
}

func TestApplyForgetSelfHostedAfterCloseReturnsErrorAndPreservesCredentials(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	hostedCreds := ByokCredentials{
		selfHosted:    true,
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "http://127.0.0.1:18080",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-keep-me",
		ModelID:       "qwen3-32b",
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, hostedCreds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          hostedDiskMode,
		"runtime":       "pi",
		"runtime_model": hostedCreds.selector(),
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
	})
	credsPath := credentialsPath(stateDir, true)
	beforeBytes, err := os.ReadFile(credsPath)
	if err != nil {
		t.Fatal(err)
	}

	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	ms.Close()

	if _, err := ms.Apply(t.Context(), ModelSourceApply{
		Mode:             "byok",
		ForgetSelfHosted: true,
	}); err == nil {
		t.Fatal("expected Apply(ForgetSelfHosted) after Close to return error, got nil")
	}

	afterBytes, err := os.ReadFile(credsPath)
	if err != nil {
		t.Fatalf("self-hosted credentials removed or unreadable after closed ForgetSelfHosted: %v", err)
	}
	if !bytes.Equal(beforeBytes, afterBytes) {
		t.Fatalf("self-hosted credentials mutated after closed ForgetSelfHosted")
	}
}

func TestLegacyOversizedByokAndSelfHostedCredentialsNeverMaterializeAndStayOnDisk(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()

	// 104-byte raw BYOK model ID -> len("localmodels-byok/") = 17, total = 121 (> 120).
	legacyByokModel := strings.Repeat("b", 104)
	legacyByokCreds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "http://127.0.0.1:18081",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-legacy-byok",
		ModelID:       legacyByokModel,
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if len(legacyByokCreds.selector()) != 121 {
		t.Fatalf("unexpected legacy BYOK selector len = %d", len(legacyByokCreds.selector()))
	}

	// 79-byte raw self-hosted model ID -> len("localmodels-byok-<24hex>/") = 42, total = 121 (> 120).
	legacyHostedModel := strings.Repeat("h", 79)
	legacyHostedCreds := ByokCredentials{
		selfHosted:    true,
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "http://127.0.0.1:18082",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-legacy-hosted",
		ModelID:       legacyHostedModel,
		ContextWindow: 65536,
		KeySaved:      true,
	}
	if len(legacyHostedCreds.selector()) != 121 {
		t.Fatalf("unexpected legacy self-hosted selector len = %d", len(legacyHostedCreds.selector()))
	}

	// 1. Direct save and Pi profile / overlay write APIs must all reject > 120-byte selectors.
	if err := SaveByokCredentials(stateDir, legacyByokCreds); err == nil {
		t.Fatal("SaveByokCredentials accepted 121-byte BYOK selector")
	}
	if err := SaveByokCredentials(stateDir, legacyHostedCreds); err == nil {
		t.Fatal("SaveByokCredentials accepted 121-byte self-hosted selector")
	}
	if _, _, err := WriteByokPiProfile(stateDir, legacyByokCreds, legacyByokCreds.BaseURL+"/v1", "openai-completions"); err == nil {
		t.Fatal("WriteByokPiProfile accepted 121-byte BYOK selector")
	}
	if _, _, err := SyncByokProviderOnly(stateDir, legacyHostedCreds, legacyHostedCreds.BaseURL+"/v1", "openai-completions"); err == nil {
		t.Fatal("SyncByokProviderOnly accepted 121-byte self-hosted selector")
	}
	if err := WriteModelSourceState(stateDir, storedModelSourceFile{
		Mode:         "byok",
		Runtime:      "pi",
		RuntimeModel: legacyByokCreds.selector(),
	}); err == nil {
		t.Fatal("WriteModelSourceState accepted 121-byte BYOK selector")
	}

	// 2. Seed legacy 104-byte byok.json and 79-byte self-hosted.json directly on disk
	//    (simulating files written by an older Daemon before the 120-byte guard).
	writeRawPrivate := func(path string, doc any) []byte {
		t.Helper()
		raw, err := json.Marshal(doc)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		return raw
	}
	byokPath := credentialsPath(stateDir, false)
	hostedPath := credentialsPath(stateDir, true)
	byokRaw := writeRawPrivate(byokPath, legacyByokCreds)
	hostedRaw := writeRawPrivate(hostedPath, legacyHostedCreds)
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": legacyByokCreds.selector(),
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
	})

	// 3. Loaders and overlay reader must reject > 120-byte selectors without touching disk.
	if creds, err := LoadByokCredentials(stateDir); err == nil || creds != nil {
		t.Fatalf("LoadByokCredentials unexpectedly loaded 104-byte legacy BYOK model: creds=%+v err=%v", creds, err)
	}
	if creds, err := loadEndpointCredentials(stateDir, true); err == nil || creds != nil {
		t.Fatalf("loadEndpointCredentials(hosted) unexpectedly loaded 79-byte legacy model: creds=%+v err=%v", creds, err)
	}
	if overlay := ReadOverlay(stateDir); overlay != nil {
		t.Fatalf("ReadOverlay unexpectedly exposed 121-byte BYOK overlay: %+v", overlay)
	}

	// 4. Startup reconcile and EnsureGatewayForModel must not materialize > 120-byte
	//    selectors into models.json or active catalogs, while Status still opens cleanly.
	ms := NewModelSource(ModelSourceOptions{StateDirectory: stateDir})
	defer ms.Close()
	ms.ReconcileOnStartup(t.Context())
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", legacyByokCreds.selector()); err == nil {
		t.Fatal("EnsureGatewayForModel unexpectedly accepted legacy 121-byte BYOK selector")
	}
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", legacyHostedCreds.selector()); err == nil {
		t.Fatal("EnsureGatewayForModel unexpectedly accepted legacy 121-byte self-hosted selector")
	}
	if _, err := ms.Status(t.Context()); err != nil {
		t.Fatalf("Status should remain readable so user can open Settings and fix model ID: %v", err)
	}
	modelsPath := filepath.Join(ManagedPiDir(stateDir), "models.json")
	if _, err := os.Stat(modelsPath); !os.IsNotExist(err) {
		for id, entry := range readManagedPiModels(ManagedPiDir(stateDir)) {
			for _, m := range entry.Models {
				if len(id+"/"+m.ID) > maxRuntimeModelSelectorBytes {
					t.Fatalf("models.json materialized oversized selector %q", id+"/"+m.ID)
				}
			}
		}
	}
	for _, m := range ManagedPiCatalogModels(stateDir, nil) {
		if len(m.ID) > maxRuntimeModelSelectorBytes {
			t.Fatalf("ManagedPiCatalogModels emitted oversized selector %q", m.ID)
		}
	}

	// 5. Legacy credential files MUST stay intact on disk for user correction.
	gotByok, err := os.ReadFile(byokPath)
	if err != nil || !bytes.Equal(gotByok, byokRaw) {
		t.Fatalf("legacy byok.json was deleted or altered on disk: err=%v", err)
	}
	gotHosted, err := os.ReadFile(hostedPath)
	if err != nil || !bytes.Equal(gotHosted, hostedRaw) {
		t.Fatalf("legacy self-hosted.json was deleted or altered on disk: err=%v", err)
	}
}

func TestModelSourceConcurrentCloseWaitsForProxySocketClosureAndRebind(t *testing.T) {
	// Not t.Parallel(): acquires package-level activeByokProxiesMu.RLock to
	// deterministically stall the first closer after proxy detachment.
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	airlock := &stubAirlockProvider{
		cfg: &privacy.AirlockConfig{
			Detector: privacy.NewHybridDetector(privacy.DetectorConfig{}),
			Policy:   privacy.NewPolicyEngine(privacy.DefaultPolicyConfig()),
			Vault:    privacy.NewVault(privacy.VaultConfig{}),
			Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
		},
	}
	airlock.active.Store(true)

	stateDir := t.TempDir()
	creds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       upstream.URL,
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-concurrent-close",
		ModelID:       "gpt-4o-mini",
		ContextWindow: 128000,
		KeySaved:      true,
	}
	if err := SaveByokCredentials(stateDir, creds); err != nil {
		t.Fatal(err)
	}
	writeModelSourceJSON(t, stateDir, map[string]any{
		"schema":        modelSourceSchema,
		"mode":          "byok",
		"runtime":       "pi",
		"runtime_model": creds.selector(),
		"gateway_url":   nil,
		"environment":   map[string]string{"PI_CODING_AGENT_DIR": ManagedPiDir(stateDir)},
	})

	ms := NewModelSource(ModelSourceOptions{
		StateDirectory: stateDir,
		HTTPClient:     upstream.Client(),
		Airlock:        airlock,
	})
	if err := ms.EnsureGatewayForModel(t.Context(), "pi", creds.selector()); err != nil {
		ms.Close()
		t.Fatalf("EnsureGatewayForModel: %v", err)
	}
	proxyBase := readManagedPiModels(ManagedPiDir(stateDir))[creds.providerID()].BaseURL
	parsed, err := url.Parse(proxyBase)
	if err != nil || parsed.Host == "" {
		ms.Close()
		t.Fatalf("invalid proxy URL %q: %v", proxyBase, err)
	}

	// Hold the active-proxy read lock so the first closer detaches proxies and
	// blocks inside proxy.Close() -> unregisterActiveByokProxy().
	activeByokProxiesMu.RLock()
	rlockHeld := true
	defer func() {
		if rlockHeld {
			activeByokProxiesMu.RUnlock()
		}
	}()

	close1Done := make(chan struct{})
	go func() {
		defer close(close1Done)
		ms.Close()
	}()

	for deadline := time.Now().Add(2 * time.Second); !ms.closedFlag.Load(); {
		if time.Now().After(deadline) {
			t.Fatal("first Close did not detach proxies in time")
		}
		time.Sleep(time.Millisecond)
	}

	close2Done := make(chan struct{})
	go func() {
		defer close(close2Done)
		ms.Close()
	}()

	// Second concurrent Close must NOT return while the first closer is still
	// shutting down the detached proxy listener.
	select {
	case <-close2Done:
		t.Fatal("second concurrent Close returned before detached proxy listener closed")
	case <-time.After(60 * time.Millisecond):
	}

	activeByokProxiesMu.RUnlock()
	rlockHeld = false

	select {
	case <-close1Done:
	case <-time.After(3 * time.Second):
		t.Fatal("first Close did not finish")
	}
	select {
	case <-close2Done:
	case <-time.After(3 * time.Second):
		t.Fatal("second Close did not finish")
	}

	if conn, dialErr := net.DialTimeout("tcp4", parsed.Host, 200*time.Millisecond); dialErr == nil {
		_ = conn.Close()
		t.Fatalf("TCP dial to %s succeeded after concurrent Close completed", parsed.Host)
	}
	ln, listenErr := net.Listen("tcp4", parsed.Host)
	if listenErr != nil {
		t.Fatalf("immediate port rebind on %s failed after concurrent Close: %v", parsed.Host, listenErr)
	}
	_ = ln.Close()
}

func TestUpgradeSyncAndNonReadyCatalogDropOversizedManagedSelectorsAndKeepSiblings(t *testing.T) {
	t.Parallel()

	legacyByokModel := strings.Repeat("b", 104)  // localmodels-byok/ + 104 = 121 bytes
	legacyHostedModel := strings.Repeat("h", 79) // localmodels-byok-<24hex>/ + 79 = 121 bytes
	unrelatedLongModel := strings.Repeat("u", 130)

	legacyByokCreds := ByokCredentials{
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "http://127.0.0.1:18091",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-legacy-byok-upgrade",
		ModelID:       legacyByokModel,
		ContextWindow: 128000,
		KeySaved:      true,
	}
	legacyHostedCreds := ByokCredentials{
		selfHosted:    true,
		Schema:        byokCredentialsSchema,
		Protocol:      "openai-chat",
		BaseURL:       "http://127.0.0.1:18092",
		Path:          "/v1",
		Endpoint:      "/chat/completions",
		APIKey:        "sk-legacy-hosted-upgrade",
		ModelID:       legacyHostedModel,
		ContextWindow: 65536,
		KeySaved:      true,
	}
	hostedProvID := legacyHostedCreds.providerID()
	byokOversizedSelector := legacyByokCreds.selector()
	hostedOversizedSelector := legacyHostedCreds.selector()
	if len(byokOversizedSelector) != 121 || len(hostedOversizedSelector) != 121 {
		t.Fatalf("unexpected test selector lengths: byok=%d hosted=%d", len(byokOversizedSelector), len(hostedOversizedSelector))
	}

	writeRaw := func(path string, v any) []byte {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		raw, err := json.MarshalIndent(v, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		return raw
	}

	assertNoOversizedManaged := func(t *testing.T, piDir string) map[string]piProviderEntry {
		t.Helper()
		providers := readManagedPiModels(piDir)
		for id, entry := range providers {
			if !isManagedByokPiProvider(id) {
				continue
			}
			if len(entry.Models) == 0 {
				t.Fatalf("managed BYOK/hosted provider %q has 0 models after filtering", id)
			}
			for _, m := range entry.Models {
				if sel := id + "/" + m.ID; len(sel) > maxRuntimeModelSelectorBytes {
					t.Fatalf("models.json still contains oversized managed selector %q (%d bytes)", sel, len(sel))
				}
			}
		}
		return providers
	}

	t.Run("with_valid_siblings_and_unrelated_provider", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		piDir := ManagedPiDir(stateDir)
		byokPath := credentialsPath(stateDir, false)
		hostedPath := credentialsPath(stateDir, true)
		byokRaw := writeRaw(byokPath, legacyByokCreds)
		hostedRaw := writeRaw(hostedPath, legacyHostedCreds)

		// Pre-existing managed models.json containing both 121-byte legacy
		// selectors, valid sibling models, and an unrelated non-managed provider.
		writeRaw(filepath.Join(piDir, "models.json"), map[string]any{
			"providers": map[string]any{
				byokPiProviderID: map[string]any{
					"baseUrl": "http://127.0.0.1:18091/v1",
					"api":     "openai-completions",
					"apiKey":  "!sk-legacy-byok-upgrade",
					"models": []map[string]any{
						{"id": legacyByokModel, "name": legacyByokModel, "contextWindow": 128000, "maxTokens": 16384},
						{"id": "gpt-4o-mini", "name": "GPT-4o Mini", "contextWindow": 128000, "maxTokens": 16384},
					},
				},
				hostedProvID: map[string]any{
					"baseUrl": "http://127.0.0.1:18092/v1",
					"api":     "openai-completions",
					"apiKey":  "!sk-legacy-hosted-upgrade",
					"models": []map[string]any{
						{"id": legacyHostedModel, "name": legacyHostedModel, "contextWindow": 65536, "maxTokens": 8192},
						{"id": "qwen3-32b", "name": "Qwen3 32B", "contextWindow": 65536, "maxTokens": 8192},
					},
				},
				"custom-user-provider": map[string]any{
					"baseUrl": "https://custom.example.com/v1",
					"api":     "openai-completions",
					"apiKey":  "custom-key",
					"models": []map[string]any{
						{"id": unrelatedLongModel, "name": "Custom Long", "contextWindow": 64000, "maxTokens": 8192},
					},
				},
			},
		})

		// 1. Local sync must strip both 121-byte managed selectors while keeping
		//    valid sibling models and custom-user-provider.
		if _, _, err := SyncLocalPiProfileWithUserHome(stateDir, "", []DirectPiModelSpec{{
			Provider:      "localmodels-lib-omlx-qwen",
			Model:         "Qwen3-4B",
			BaseURL:       "http://127.0.0.1:18123/v1",
			ContextTokens: 32768,
			Engine:        EngineOMLX,
		}}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfileWithUserHome: %v", err)
		}
		providers := assertNoOversizedManaged(t, piDir)
		if !providerHasModel(providers, byokPiProviderID, "gpt-4o-mini") {
			t.Fatalf("local sync dropped valid sibling BYOK model: %+v", providers[byokPiProviderID])
		}
		if !providerHasModel(providers, hostedProvID, "qwen3-32b") {
			t.Fatalf("local sync dropped valid sibling hosted model: %+v", providers[hostedProvID])
		}
		if !providerHasModel(providers, "custom-user-provider", unrelatedLongModel) {
			t.Fatalf("local sync dropped unrelated non-managed provider: %+v", providers["custom-user-provider"])
		}

		// Re-seed oversized entries directly into models.json, then run external gateway sync.
		writeRaw(filepath.Join(piDir, "models.json"), map[string]any{
			"providers": map[string]any{
				byokPiProviderID: map[string]any{
					"baseUrl": "http://127.0.0.1:18091/v1",
					"api":     "openai-completions",
					"apiKey":  "!sk-legacy-byok-upgrade",
					"models": []map[string]any{
						{"id": legacyByokModel, "name": legacyByokModel, "contextWindow": 128000, "maxTokens": 16384},
						{"id": "gpt-4o-mini", "name": "GPT-4o Mini", "contextWindow": 128000, "maxTokens": 16384},
					},
				},
				hostedProvID: map[string]any{
					"baseUrl": "http://127.0.0.1:18092/v1",
					"api":     "openai-completions",
					"apiKey":  "!sk-legacy-hosted-upgrade",
					"models": []map[string]any{
						{"id": legacyHostedModel, "name": legacyHostedModel, "contextWindow": 65536, "maxTokens": 8192},
						{"id": "qwen3-32b", "name": "Qwen3 32B", "contextWindow": 65536, "maxTokens": 8192},
					},
				},
				"custom-user-provider": map[string]any{
					"baseUrl": "https://custom.example.com/v1",
					"api":     "openai-completions",
					"apiKey":  "custom-key",
					"models": []map[string]any{
						{"id": unrelatedLongModel, "name": "Custom Long", "contextWindow": 64000, "maxTokens": 8192},
					},
				},
			},
		})
		managedPiModelsCache.invalidate(filepath.Join(piDir, "models.json"))

		if _, written, err := SyncExternalGatewayPiProfile(stateDir, "", []ExternalGatewayModel{{
			ID:            "anthropic/claude-sonnet-4-5",
			DisplayName:   "Claude Sonnet 4.5",
			ContextWindow: 200000,
		}}, "http://127.0.0.1:41235/v1", "", false, ""); err != nil || written != 1 {
			t.Fatalf("SyncExternalGatewayPiProfile: written=%d err=%v", written, err)
		}
		providers = assertNoOversizedManaged(t, piDir)
		if !providerHasModel(providers, byokPiProviderID, "gpt-4o-mini") {
			t.Fatalf("external gateway sync dropped valid sibling BYOK model: %+v", providers[byokPiProviderID])
		}
		if !providerHasModel(providers, hostedProvID, "qwen3-32b") {
			t.Fatalf("external gateway sync dropped valid sibling hosted model: %+v", providers[hostedProvID])
		}
		if !providerHasModel(providers, "custom-user-provider", unrelatedLongModel) {
			t.Fatalf("external gateway sync dropped unrelated non-managed provider: %+v", providers["custom-user-provider"])
		}

		// Legacy credential files on disk must stay byte-for-byte untouched.
		if got, err := os.ReadFile(byokPath); err != nil || !bytes.Equal(got, byokRaw) {
			t.Fatalf("legacy byok.json mutated on disk: err=%v", err)
		}
		if got, err := os.ReadFile(hostedPath); err != nil || !bytes.Equal(got, hostedRaw) {
			t.Fatalf("legacy self-hosted.json mutated on disk: err=%v", err)
		}
	})

	t.Run("oversized_only_providers_removed_and_not_reemitted", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		piDir := ManagedPiDir(stateDir)
		byokPath := credentialsPath(stateDir, false)
		hostedPath := credentialsPath(stateDir, true)
		byokRaw := writeRaw(byokPath, legacyByokCreds)
		hostedRaw := writeRaw(hostedPath, legacyHostedCreds)
		writeRaw(filepath.Join(piDir, "models.json"), map[string]any{
			"providers": map[string]any{
				byokPiProviderID: map[string]any{
					"baseUrl": "http://127.0.0.1:18091/v1",
					"api":     "openai-completions",
					"apiKey":  "!sk-legacy-byok-upgrade",
					"models":  []map[string]any{{"id": legacyByokModel, "name": legacyByokModel, "contextWindow": 128000, "maxTokens": 16384}},
				},
				hostedProvID: map[string]any{
					"baseUrl": "http://127.0.0.1:18092/v1",
					"api":     "openai-completions",
					"apiKey":  "!sk-legacy-hosted-upgrade",
					"models":  []map[string]any{{"id": legacyHostedModel, "name": legacyHostedModel, "contextWindow": 65536, "maxTokens": 8192}},
				},
			},
		})

		if _, _, err := SyncLocalPiProfileWithUserHome(stateDir, "", []DirectPiModelSpec{{
			Provider:      "localmodels-lib-omlx-qwen",
			Model:         "Qwen3-4B",
			BaseURL:       "http://127.0.0.1:18123/v1",
			ContextTokens: 32768,
			Engine:        EngineOMLX,
		}}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfileWithUserHome: %v", err)
		}
		providers := assertNoOversizedManaged(t, piDir)
		if _, ok := providers[byokPiProviderID]; ok {
			t.Fatalf("expected oversized-only BYOK provider removed, got %+v", providers[byokPiProviderID])
		}
		if _, ok := providers[hostedProvID]; ok {
			t.Fatalf("expected oversized-only hosted provider removed, got %+v", providers[hostedProvID])
		}
		if got, err := os.ReadFile(byokPath); err != nil || !bytes.Equal(got, byokRaw) {
			t.Fatalf("legacy byok.json mutated on disk: err=%v", err)
		}
		if got, err := os.ReadFile(hostedPath); err != nil || !bytes.Equal(got, hostedRaw) {
			t.Fatalf("legacy self-hosted.json mutated on disk: err=%v", err)
		}
	})

	t.Run("non_ready_and_nil_catalog_early_returns_filter_oversized_managed_models", func(t *testing.T) {
		t.Parallel()
		validByok := byokPiProviderID + "/gpt-4o-mini"
		validHosted := hostedProvID + "/qwen3-32b"
		unrelated := "custom-user-provider/" + unrelatedLongModel

		makeDiag := func(status string) []provider.RuntimeDiagnostic {
			return []provider.RuntimeDiagnostic{{
				Type:   "pi",
				Status: status,
				Models: []provider.RuntimeModel{
					{ID: byokOversizedSelector, Label: "Oversized BYOK"},
					{ID: hostedOversizedSelector, Label: "Oversized Hosted"},
					{ID: validByok, Label: "Valid BYOK"},
					{ID: validHosted, Label: "Valid Hosted"},
					{ID: unrelated, Label: "Unrelated Custom"},
				},
			}}
		}

		cat := NewPiCatalog(t.TempDir())
		for _, tc := range []struct {
			name string
			cat  *PiCatalog
			diag []provider.RuntimeDiagnostic
		}{
			{name: "non_ready_unavailable", cat: cat, diag: makeDiag("unavailable")},
			{name: "non_ready_error", cat: cat, diag: makeDiag("error")},
			{name: "nil_catalog_ready", cat: nil, diag: makeDiag("ready")},
			{name: "nil_catalog_unavailable", cat: nil, diag: makeDiag("unavailable")},
		} {
			t.Run(tc.name, func(t *testing.T) {
				merged := tc.cat.MergeWithContext(tc.diag, nil, nil, nil, "", nil, false)
				if len(merged) != 1 {
					t.Fatalf("unexpected diagnostic count %d", len(merged))
				}
				ids := make([]string, 0, len(merged[0].Models))
				for _, m := range merged[0].Models {
					ids = append(ids, m.ID)
				}
				if slices.Contains(ids, byokOversizedSelector) || slices.Contains(ids, hostedOversizedSelector) {
					t.Fatalf("%s retained oversized managed selectors: %v", tc.name, ids)
				}
				for _, want := range []string{validByok, validHosted, unrelated} {
					if !slices.Contains(ids, want) {
						t.Fatalf("%s dropped expected valid/unrelated model %q; got %v", tc.name, want, ids)
					}
				}
			})
		}
	})
}

func TestR5LocalModelsWhitespacePaddedOversizedCustomSuffixAndGatewayPreservation(t *testing.T) {
	t.Parallel()

	t.Run("P2-5_trailing_space_padded_121_byte_selector_and_override_pruned_in_both_syncs", func(t *testing.T) {
		t.Parallel()
		// len("localmodels-byok/") == 17; 103 + 1 trailing space = 104 -> 121 raw bytes (120 trimmed).
		paddedByokModel := strings.Repeat("p", 103) + " "
		if len(byokPiProviderID+"/"+paddedByokModel) != 121 {
			t.Fatalf("unexpected raw selector len = %d", len(byokPiProviderID+"/"+paddedByokModel))
		}

		seedModelsJSON := func(t *testing.T, piDir string) {
			t.Helper()
			if err := os.MkdirAll(piDir, 0o700); err != nil {
				t.Fatal(err)
			}
			raw, err := json.MarshalIndent(map[string]any{
				"providers": map[string]any{
					byokPiProviderID: map[string]any{
						"baseUrl": "http://127.0.0.1:18095/v1",
						"api":     "openai-completions",
						"apiKey":  "!sk-padded",
						"modelOverrides": map[string]any{
							paddedByokModel: map[string]any{"maxTokens": 4096},
							"gpt-4o-mini":   map[string]any{"maxTokens": 8192},
						},
						"models": []map[string]any{
							{"id": paddedByokModel, "name": "Padded Oversized", "contextWindow": 128000, "maxTokens": 16384},
							{"id": "gpt-4o-mini", "name": "GPT-4o Mini", "contextWindow": 128000, "maxTokens": 16384},
						},
					},
				},
			}, "", "  ")
			if err != nil {
				t.Fatal(err)
			}
			modelsPath := filepath.Join(piDir, "models.json")
			if err := os.WriteFile(modelsPath, raw, 0o600); err != nil {
				t.Fatal(err)
			}
			managedPiModelsCache.invalidate(modelsPath)
		}

		assertPaddedRemoved := func(t *testing.T, piDir, label string) {
			t.Helper()
			raw, err := os.ReadFile(filepath.Join(piDir, "models.json"))
			if err != nil {
				t.Fatalf("%s read models.json: %v", label, err)
			}
			if strings.Contains(string(raw), paddedByokModel) {
				t.Fatalf("%s retained 121-byte whitespace-padded selector or override in models.json: %s", label, string(raw))
			}
			providers := readManagedPiModels(piDir)
			if !providerHasModel(providers, byokPiProviderID, "gpt-4o-mini") {
				t.Fatalf("%s dropped valid sibling gpt-4o-mini: %+v", label, providers[byokPiProviderID])
			}
		}

		// Local sync.
		stateDirLocal := t.TempDir()
		piDirLocal := ManagedPiDir(stateDirLocal)
		seedModelsJSON(t, piDirLocal)
		if _, _, err := SyncLocalPiProfileWithUserHome(stateDirLocal, "", []DirectPiModelSpec{{
			Provider:      "localmodels-lib-omlx-test",
			Model:         "Qwen3-4B",
			BaseURL:       "http://127.0.0.1:18124/v1",
			ContextTokens: 32768,
			Engine:        EngineOMLX,
		}}, ""); err != nil {
			t.Fatalf("SyncLocalPiProfileWithUserHome: %v", err)
		}
		assertPaddedRemoved(t, piDirLocal, "local_sync")

		// External gateway sync.
		stateDirGW := t.TempDir()
		piDirGW := ManagedPiDir(stateDirGW)
		seedModelsJSON(t, piDirGW)
		if _, written, err := SyncExternalGatewayPiProfile(stateDirGW, "", []ExternalGatewayModel{{
			ID:            "anthropic/claude-sonnet-4-5",
			DisplayName:   "Claude Sonnet 4.5",
			ContextWindow: 200000,
		}}, "http://127.0.0.1:41236/v1", "", false, ""); err != nil || written != 1 {
			t.Fatalf("SyncExternalGatewayPiProfile: written=%d err=%v", written, err)
		}
		assertPaddedRemoved(t, piDirGW, "external_gateway_sync")
	})

	t.Run("P2-6_custom_provider_with_localmodels_byok_suffix_never_filtered", func(t *testing.T) {
		t.Parallel()
		shortCustom := "custom/foo/localmodels-byok"
		longCustom := "custom/" + strings.Repeat("x", 120) + "/localmodels-byok"
		if IsByokRuntimeModel(shortCustom) || IsByokRuntimeModel(longCustom) {
			t.Fatalf("IsByokRuntimeModel misclassified custom provider suffix: short=%v long=%v",
				IsByokRuntimeModel(shortCustom), IsByokRuntimeModel(longCustom))
		}
		if !IsByokRuntimeModel("localmodels/localmodels-byok") || !IsByokRuntimeModel("localmodels-byok/gpt-5") {
			t.Fatal("IsByokRuntimeModel failed to match genuine managed BYOK selectors")
		}

		oversizedManaged := byokPiProviderID + "/" + strings.Repeat("b", 104)
		diag := []provider.RuntimeDiagnostic{{
			Type:   "pi",
			Status: "unavailable",
			Models: []provider.RuntimeModel{
				{ID: shortCustom, Label: "Short Custom"},
				{ID: longCustom, Label: "Long Custom"},
				{ID: oversizedManaged, Label: "Oversized Managed"},
			},
		}}
		cat := NewPiCatalog(t.TempDir())
		merged := cat.MergeWithContext(diag, nil, nil, nil, "", nil, false)
		ids := make([]string, 0, len(merged[0].Models))
		for _, m := range merged[0].Models {
			ids = append(ids, m.ID)
		}
		if !slices.Contains(ids, shortCustom) || !slices.Contains(ids, longCustom) {
			t.Fatalf("custom providers ending in /localmodels-byok were filtered out: %v", ids)
		}
		if slices.Contains(ids, oversizedManaged) {
			t.Fatalf("oversized managed selector was not filtered: %v", ids)
		}
	})

	t.Run("P2-7_external_gateway_sync_preserves_custom_provider_raw_fields_verbatim", func(t *testing.T) {
		t.Parallel()
		stateDir := t.TempDir()
		piDir := ManagedPiDir(stateDir)
		if err := os.MkdirAll(piDir, 0o700); err != nil {
			t.Fatal(err)
		}
		modelsPath := filepath.Join(piDir, "models.json")
		seed := map[string]any{
			"customTopLevel": "keep-me",
			"providers": map[string]any{
				"my-custom-provider": map[string]any{
					"baseUrl":    "https://custom.example.com/v1",
					"api":        "openai-completions",
					"apiKey":     "custom-secret",
					"authHeader": true,
					"modelOverrides": map[string]any{
						"my-model": map[string]any{"maxTokens": 4096},
					},
					"models": []map[string]any{
						{
							"id":            "my-model",
							"name":          "My Custom Model",
							"contextWindow": 64000,
							"maxTokens":     8192,
							"headers": map[string]any{
								"X-Custom-Header": "preserve-verbatim",
							},
						},
					},
				},
			},
		}
		rawSeed, err := json.MarshalIndent(seed, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(modelsPath, rawSeed, 0o600); err != nil {
			t.Fatal(err)
		}

		if _, written, err := SyncExternalGatewayPiProfile(stateDir, "", []ExternalGatewayModel{{
			ID:            "anthropic/claude-sonnet-4-5",
			DisplayName:   "Claude Sonnet 4.5",
			ContextWindow: 200000,
		}}, "http://127.0.0.1:41237/v1", "", false, ""); err != nil || written != 1 {
			t.Fatalf("SyncExternalGatewayPiProfile: written=%d err=%v", written, err)
		}

		rawAfter, err := os.ReadFile(modelsPath)
		if err != nil {
			t.Fatal(err)
		}
		var parsed map[string]any
		if err := json.Unmarshal(rawAfter, &parsed); err != nil {
			t.Fatal(err)
		}
		if parsed["customTopLevel"] != "keep-me" {
			t.Fatalf("top-level custom field lost: %s", string(rawAfter))
		}
		provMap, ok := parsed["providers"].(map[string]any)
		if !ok {
			t.Fatalf("missing providers object: %s", string(rawAfter))
		}
		custom, ok := provMap["my-custom-provider"].(map[string]any)
		if !ok {
			t.Fatalf("my-custom-provider lost: %s", string(rawAfter))
		}
		if custom["authHeader"] != true {
			t.Fatalf("authHeader lost on custom provider: %#v", custom)
		}
		overrides, ok := custom["modelOverrides"].(map[string]any)
		if !ok || overrides["my-model"] == nil {
			t.Fatalf("modelOverrides lost on custom provider: %#v", custom)
		}
		modelsList, ok := custom["models"].([]any)
		if !ok || len(modelsList) != 1 {
			t.Fatalf("models lost on custom provider: %#v", custom)
		}
		modelObj, _ := modelsList[0].(map[string]any)
		headers, ok := modelObj["headers"].(map[string]any)
		if !ok || headers["X-Custom-Header"] != "preserve-verbatim" {
			t.Fatalf("per-model headers lost on custom provider: %#v", modelObj)
		}
	})
}

// TestR6LocalModelsSelectorRawLengthAndGatewayDefaultBounds covers Codex R6
// P2-6 (persisted model-source.json raw 120/121-byte selector validation on
// both write and read for BYOK and self-hosted, including trailing space) and
// P2-7 (external gateway 120-byte qualified Pi selector bound for both
// priority default and normal models, preserving bad-JSON refusal and custom
// fields).
func TestR6LocalModelsSelectorRawLengthAndGatewayDefaultBounds(t *testing.T) {
	t.Run("P2_6_model_source_raw_120_121_bounds_for_byok_and_self_hosted", func(t *testing.T) {
		hostedProvider := byokPiProviderID + "-" + strings.Repeat("a", hostedProviderHashHexLen)
		cases := []struct {
			name     string
			mode     string
			selector string
			wantOK   bool
		}{
			{
				name:     "byok_exact_120",
				mode:     "byok",
				selector: byokPiProviderID + "/" + strings.Repeat("z", maxRuntimeModelSelectorBytes-len(byokPiProviderID)-1),
				wantOK:   true,
			},
			{
				name:     "byok_padded_121",
				mode:     "byok",
				selector: byokPiProviderID + "/" + strings.Repeat("z", maxRuntimeModelSelectorBytes-len(byokPiProviderID)-1) + " ",
				wantOK:   false,
			},
			{
				name:     "hosted_exact_120",
				mode:     hostedDiskMode,
				selector: hostedProvider + "/" + strings.Repeat("h", maxRuntimeModelSelectorBytes-len(hostedProvider)-1),
				wantOK:   true,
			},
			{
				name:     "hosted_padded_121",
				mode:     hostedDiskMode,
				selector: hostedProvider + "/" + strings.Repeat("h", maxRuntimeModelSelectorBytes-len(hostedProvider)-1) + " ",
				wantOK:   false,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				stateDir := t.TempDir()
				doc := storedModelSourceFile{
					Schema:       modelSourceSchema,
					Mode:         tc.mode,
					Runtime:      "pi",
					RuntimeModel: tc.selector,
				}
				err := WriteModelSourceState(stateDir, doc)
				if tc.wantOK {
					if err != nil {
						t.Fatalf("WriteModelSourceState(%q, len=%d) = %v, want nil", tc.selector, len(tc.selector), err)
					}
					if overlay := ReadOverlay(stateDir); overlay == nil {
						t.Fatalf("ReadOverlay rejected valid 120-byte selector %q", tc.selector)
					}
					return
				}
				if err == nil {
					t.Fatalf("WriteModelSourceState accepted oversized raw selector (len=%d)", len(tc.selector))
				}
				// Also seed model-source.json directly on disk to prove ReadOverlay rejects it.
				raw, mErr := json.Marshal(doc)
				if mErr != nil {
					t.Fatal(mErr)
				}
				path := filepath.Join(stateDir, "model-source.json")
				if wErr := os.WriteFile(path, raw, 0o600); wErr != nil {
					t.Fatal(wErr)
				}
				overlayFileCache.invalidate(path)
				if overlay := ReadOverlay(stateDir); overlay != nil {
					t.Fatalf("ReadOverlay accepted oversized raw selector (len=%d): %+v", len(tc.selector), overlay)
				}
			})
		}
	})

	t.Run("P2_7_external_gateway_selector_bound_and_default_selection", func(t *testing.T) {
		for _, totalLen := range []int{120, 121} {
			stateDir := t.TempDir()
			piDir := ManagedPiDir(stateDir)
			if err := os.MkdirAll(piDir, 0o700); err != nil {
				t.Fatal(err)
			}
			modelsPath := filepath.Join(piDir, "models.json")
			badJSON := []byte(`{"providers":{`)
			if err := os.WriteFile(modelsPath, badJSON, 0o600); err != nil {
				t.Fatal(err)
			}

			modelID := strings.Repeat("m", totalLen-len(ExternalGatewayProviderMagpie)-1)
			if _, _, err := SyncExternalGatewayPiProfile(
				stateDir, "", []ExternalGatewayModel{{ID: modelID}},
				"http://127.0.0.1:41235/v1", "", true, modelID,
			); err == nil {
				t.Fatalf("totalLen=%d: expected bad JSON refusal, got nil", totalLen)
			}
			afterBad, err := os.ReadFile(modelsPath)
			if err != nil || string(afterBad) != string(badJSON) {
				t.Fatalf("totalLen=%d: bad JSON was overwritten: %q", totalLen, string(afterBad))
			}

			seed := `{"tag":9007199254740993,"providers":{"mycustom":{"authHeader":false,"modelOverrides":{"x":{"headers":{"X-Value":"a&b"}}},"models":[{"id":"x","headers":{"X-R6":"ok"},"extra":9007199254740993}]}}}`
			if err := os.WriteFile(modelsPath, []byte(seed), 0o600); err != nil {
				t.Fatal(err)
			}
			_, written, err := SyncExternalGatewayPiProfile(
				stateDir, "", []ExternalGatewayModel{{ID: modelID}},
				"http://127.0.0.1:41235/v1", "", true, modelID,
			)
			if err != nil {
				t.Fatalf("totalLen=%d: SyncExternalGatewayPiProfile err=%v", totalLen, err)
			}
			settings := readManagedPiSettings(piDir)
			if totalLen == 120 {
				if written != 1 || settings.DefaultProvider != ExternalGatewayProviderMagpie || settings.DefaultModel != modelID {
					t.Fatalf("totalLen=120: written=%d settings=%+v", written, settings)
				}
			} else {
				if written != 0 || settings.DefaultModel == modelID {
					t.Fatalf("totalLen=121: oversized gateway model was written/selected: written=%d settings=%+v", written, settings)
				}
			}
			rawAfter, err := os.ReadFile(modelsPath)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(rawAfter), "9007199254740993") || !strings.Contains(string(rawAfter), `"authHeader": false`) && !strings.Contains(string(rawAfter), `"authHeader":false`) {
				t.Fatalf("custom JSON fields/numbers lost: %s", string(rawAfter))
			}
		}

		// When an oversized priority default is paired with a valid sibling, only
		// the valid sibling is written and chosen as default.
		stateDir := t.TempDir()
		overID := strings.Repeat("m", 121-len(ExternalGatewayProviderMagpie)-1)
		validID := "anthropic/claude-sonnet-4-5"
		_, written, err := SyncExternalGatewayPiProfile(
			stateDir, "",
			[]ExternalGatewayModel{{ID: overID}, {ID: validID}},
			"http://127.0.0.1:41235/v1", "", true, overID,
		)
		if err != nil {
			t.Fatalf("SyncExternalGatewayPiProfile with mixed models: %v", err)
		}
		settings := readManagedPiSettings(ManagedPiDir(stateDir))
		if written != 1 || settings.DefaultProvider != ExternalGatewayProviderMagpie || settings.DefaultModel != validID {
			t.Fatalf("mixed gateway models: written=%d settings=%+v, want written=1 default=%s", written, settings, validID)
		}
	})

	t.Run("R7_P2_6_clears_stale_oversized_gateway_default_and_preserves_unrelated_settings", func(t *testing.T) {
		stateDir := t.TempDir()
		piDir := ManagedPiDir(stateDir)
		if err := os.MkdirAll(piDir, 0o700); err != nil {
			t.Fatal(err)
		}
		overID := strings.Repeat("m", 121-len(ExternalGatewayProviderMagpie)-1)
		// Seed settings.json with a stale 121-byte extgw-magpie default plus an
		// unrelated custom setting that must survive untouched.
		settingsPath := filepath.Join(piDir, "settings.json")
		seed, err := json.Marshal(map[string]any{
			"defaultProvider":      ExternalGatewayProviderMagpie,
			"defaultModel":         overID,
			"defaultThinkingLevel": "high",
			"customFlag":           "keep-me",
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(settingsPath, seed, 0o600); err != nil {
			t.Fatal(err)
		}

		_, written, err := SyncExternalGatewayPiProfile(
			stateDir, "", []ExternalGatewayModel{{ID: overID}},
			"http://127.0.0.1:41235/v1", "", true, overID,
		)
		if err != nil {
			t.Fatalf("SyncExternalGatewayPiProfile: %v", err)
		}
		if written != 0 {
			t.Fatalf("written = %d, want 0", written)
		}
		settings := readManagedPiSettings(piDir)
		if settings.DefaultProvider != "" || settings.DefaultModel != "" {
			t.Fatalf("stale oversized gateway default survived: %+v", settings)
		}
		if settings.DefaultThinkingLevel != "high" {
			t.Fatalf("defaultThinkingLevel lost: %+v", settings)
		}
		rawAfter, err := os.ReadFile(settingsPath)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(rawAfter), `"customFlag"`) || !strings.Contains(string(rawAfter), `"keep-me"`) {
			t.Fatalf("unrelated settings.json key lost: %s", string(rawAfter))
		}

		// Also verify an unrelated non-gateway default is NOT cleared when 0
		// gateway models remain.
		otherSeed := `{"defaultProvider":"anthropic","defaultModel":"claude-sonnet-4-5","customFlag":"still-here"}`
		if err := os.WriteFile(settingsPath, []byte(otherSeed), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, written, err := SyncExternalGatewayPiProfile(
			stateDir, "", []ExternalGatewayModel{{ID: overID}},
			"http://127.0.0.1:41235/v1", "", true, overID,
		); err != nil || written != 0 {
			t.Fatalf("SyncExternalGatewayPiProfile(other default): written=%d err=%v", written, err)
		}
		otherAfter := readManagedPiSettings(piDir)
		if otherAfter.DefaultProvider != "anthropic" || otherAfter.DefaultModel != "claude-sonnet-4-5" {
			t.Fatalf("unrelated default provider was overwritten: %+v", otherAfter)
		}
	})

	t.Run("R8_P2_5_concurrent_settings_writer_survives_gateway_default_cleanup", func(t *testing.T) {
		stateDir := t.TempDir()
		piDir := ManagedPiDir(stateDir)
		if err := os.MkdirAll(piDir, 0o700); err != nil {
			t.Fatal(err)
		}
		settingsPath := filepath.Join(piDir, "settings.json")
		initial := `{"defaultProvider":"extgw-magpie","defaultModel":"old","defaultThinkingLevel":"high","custom":"kept"}`
		if err := os.WriteFile(settingsPath, []byte(initial), 0o600); err != nil {
			t.Fatal(err)
		}

		unlock, err := acquirePiFileLock(settingsPath)
		if err != nil {
			t.Fatalf("acquirePiFileLock: %v", err)
		}

		done := make(chan error, 1)
		go func() {
			_, _, syncErr := SyncExternalGatewayPiProfile(
				stateDir,
				"",
				[]ExternalGatewayModel{{ID: strings.Repeat("m", 121)}},
				"http://127.0.0.1:41235/v1",
				"",
				true,
				"",
			)
			done <- syncErr
		}()

		for range 250 {
			if _, statErr := os.Stat(filepath.Join(piDir, "models.json")); statErr == nil {
				break
			}
			time.Sleep(time.Millisecond)
		}
		time.Sleep(80 * time.Millisecond)

		competing := `{"defaultProvider":"anthropic","defaultModel":"user-choice","defaultThinkingLevel":"low","custom":"kept"}`
		if err := os.WriteFile(settingsPath, []byte(competing), 0o600); err != nil {
			unlock()
			t.Fatal(err)
		}
		unlock()

		if syncErr := <-done; syncErr != nil {
			t.Fatalf("SyncExternalGatewayPiProfile failed: %v", syncErr)
		}

		raw, err := os.ReadFile(settingsPath)
		if err != nil {
			t.Fatal(err)
		}
		var doc map[string]any
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatalf("unmarshal settings.json: %v", err)
		}
		if doc["defaultProvider"] != "anthropic" || doc["defaultModel"] != "user-choice" || doc["defaultThinkingLevel"] != "low" || doc["custom"] != "kept" {
			t.Fatalf("concurrent non-gateway settings selection was clobbered: %s", string(raw))
		}
	})
}
