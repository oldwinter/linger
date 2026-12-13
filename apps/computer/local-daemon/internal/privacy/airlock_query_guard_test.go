package privacy

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

func TestAirlockRejectsNonPostInferenceEndpoints(t *testing.T) {
	t.Parallel()

	paths := []string{
		"/v1/chat/completions",
		"/chat/completions",
		"/v1/chat/completions/",
		"/v1/CHAT/COMPLETIONS",
		"/v1/foo/../chat/completions",
		"/v1/responses",
		"/responses",
		"/v1/messages",
		"/messages",
		"/v1/messages/count_tokens",
		"/v1/completions",
		"/v1/embeddings",
	}
	methods := []string{http.MethodGet, http.MethodHead, http.MethodOptions, http.MethodDelete}

	t.Run("AirlockRoundTripper", func(t *testing.T) {
		t.Parallel()
		var upstreamCalls atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer upstream.Close()

		audit := NewAuditStore(64)
		rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
			Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:    NewPolicyEngine(DefaultPolicyConfig()),
			Vault:     NewVault(VaultConfig{}),
			AuditSink: audit,
			Logger:    slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})
		client := &http.Client{Transport: rt}

		for _, route := range paths {
			for _, method := range methods {
				req, err := http.NewRequest(method, upstream.URL+route, nil)
				if err != nil {
					t.Fatalf("new request %s %s: %v", method, route, err)
				}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("roundtrip %s %s: %v", method, route, err)
				}
				body, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusMethodNotAllowed {
					t.Fatalf("%s %s status = %d, want 405 (body=%s)", method, route, resp.StatusCode, string(body))
				}
				if resp.Header.Get(HeaderAirlockAction) != string(ActionBlock) {
					t.Fatalf("%s %s action = %q, want block", method, route, resp.Header.Get(HeaderAirlockAction))
				}
			}
		}

		// Custom rewritten path carrying explicit WireProtocol context must also reject GET.
		ctxReq, err := http.NewRequest(http.MethodGet, upstream.URL+"/custom/inference", nil)
		if err != nil {
			t.Fatalf("new custom request: %v", err)
		}
		ctxReq = ctxReq.WithContext(WithWireProtocol(ctxReq.Context(), ProtocolOpenAIChat))
		resp, err := client.Do(ctxReq)
		if err != nil {
			t.Fatalf("custom GET: %v", err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusMethodNotAllowed {
			t.Fatalf("custom GET status = %d, want 405", resp.StatusCode)
		}

		if got := upstreamCalls.Load(); got != 0 {
			t.Fatalf("non-POST inference requests reached upstream %d times, want 0", got)
		}
		recent := audit.Recent(10)
		if len(recent) == 0 || recent[0].BlockedReason != "inference_method_not_allowed" {
			t.Fatalf("expected inference_method_not_allowed audit record, got %+v", recent)
		}
	})

	t.Run("AirlockHandler", func(t *testing.T) {
		t.Parallel()
		var upstreamCalls atomic.Int32
		audit := NewAuditStore(64)
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:    NewPolicyEngine(DefaultPolicyConfig()),
			Vault:     NewVault(VaultConfig{}),
			AuditSink: audit,
			Logger:    slog.New(slog.NewJSONHandler(io.Discard, nil)),
		})

		for _, route := range paths {
			for _, method := range methods {
				req := httptest.NewRequest(method, route, nil)
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != http.StatusMethodNotAllowed {
					t.Fatalf("%s %s status = %d, want 405 (body=%s)", method, route, rec.Code, rec.Body.String())
				}
				if rec.Header().Get(HeaderAirlockAction) != string(ActionBlock) {
					t.Fatalf("%s %s action = %q, want block", method, route, rec.Header().Get(HeaderAirlockAction))
				}
			}
		}
		if got := upstreamCalls.Load(); got != 0 {
			t.Fatalf("non-POST inference requests reached handler upstream %d times, want 0", got)
		}
		recent := audit.Recent(10)
		if len(recent) == 0 || recent[0].BlockedReason != "inference_method_not_allowed" {
			t.Fatalf("expected inference_method_not_allowed audit record, got %+v", recent)
		}
	})
}

func TestAirlockBlocksSensitiveAndMalformedQueryStringsOnPostAndReadOnly(t *testing.T) {
	t.Parallel()

	awsKey := testFakeAWSKey()
	pemKey := testFakePEMKey()
	secretEmail := "cto@acme-robotics.internal"
	cleanPostBody := `{"model":"gpt-5","messages":[{"role":"user","content":"hello"}]}`

	encodedAWS := strings.Replace(awsKey, "AKIA", "%41%4B%49%41", 1)
	doubleEncodedAWS := strings.Replace(awsKey, "AKIA", "%2541KIA", 1)
	encodedPEM := url.QueryEscape(pemKey)

	cases := []struct {
		name       string
		method     string
		target     string
		body       string
		wantStatus int
		wantReason string
	}{
		{
			name:       "POST inference with raw AWS key in query",
			method:     http.MethodPost,
			target:     "/v1/chat/completions?leaked=" + awsKey,
			body:       cleanPostBody,
			wantStatus: http.StatusForbidden,
			wantReason: "sensitive_query_string",
		},
		{
			name:       "POST inference with percent-encoded AWS key in query",
			method:     http.MethodPost,
			target:     "/v1/chat/completions?leaked=" + encodedAWS,
			body:       cleanPostBody,
			wantStatus: http.StatusForbidden,
			wantReason: "sensitive_query_string",
		},
		{
			name:       "POST inference with double-encoded AWS key in query",
			method:     http.MethodPost,
			target:     "/v1/responses?leaked=" + doubleEncodedAWS,
			body:       `{"model":"gpt-5","input":"hello"}`,
			wantStatus: http.StatusForbidden,
			wantReason: "sensitive_query_string",
		},
		{
			name:       "POST inference with PEM private key in query",
			method:     http.MethodPost,
			target:     "/v1/messages?beta=true&key=" + encodedPEM,
			body:       cleanPostBody,
			wantStatus: http.StatusForbidden,
			wantReason: "sensitive_query_string",
		},
		{
			name:       "GET models with raw AWS key in query",
			method:     http.MethodGet,
			target:     "/v1/models?leaked=" + awsKey,
			wantStatus: http.StatusForbidden,
			wantReason: "sensitive_query_string",
		},
		{
			name:       "HEAD models with secret in query parameter name",
			method:     http.MethodHead,
			target:     "/v1/models?" + awsKey + "=1",
			wantStatus: http.StatusForbidden,
			wantReason: "sensitive_query_string",
		},
		{
			name:       "GET models with percent-encoded email in query",
			method:     http.MethodGet,
			target:     "/v1/models?user=" + url.QueryEscape(secretEmail),
			wantStatus: http.StatusForbidden,
			wantReason: "sensitive_query_string",
		},
		{
			name:       "GET models with malformed percent escape fails closed",
			method:     http.MethodGet,
			target:     "/v1/models?leaked=abc%ZZ",
			wantStatus: http.StatusBadRequest,
			wantReason: "invalid_query_encoding",
		},
		{
			name:       "POST inference with semicolon query smuggling fails closed",
			method:     http.MethodPost,
			target:     "/v1/chat/completions?ok=1;leaked=" + awsKey,
			body:       cleanPostBody,
			wantStatus: http.StatusBadRequest,
			wantReason: "invalid_query_encoding",
		},
	}

	assertNoSecretLeaked := func(t *testing.T, label, payload string) {
		t.Helper()
		for _, secret := range []string{awsKey, secretEmail, "TESTKEYMATERIAL0123456789ABCDEF"} {
			if strings.Contains(payload, secret) {
				t.Fatalf("%s leaked raw secret %q: %s", label, secret, payload)
			}
		}
	}

	t.Run("AirlockRoundTripper", func(t *testing.T) {
		t.Parallel()
		var upstreamCalls atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}))
		defer upstream.Close()

		var logBuf bytes.Buffer
		audit := NewAuditStore(64)
		rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
			Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:    NewPolicyEngine(DefaultPolicyConfig()),
			Vault:     NewVault(VaultConfig{}),
			AuditSink: audit,
			Logger:    slog.New(slog.NewJSONHandler(&logBuf, nil)),
		})
		client := &http.Client{Transport: rt}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				var bodyReader io.Reader
				if tc.body != "" {
					bodyReader = strings.NewReader(tc.body)
				}
				req, err := http.NewRequest(tc.method, upstream.URL+tc.target, bodyReader)
				if err != nil {
					t.Fatalf("new request: %v", err)
				}
				if tc.body != "" {
					req.Header.Set("Content-Type", "application/json")
				}
				resp, err := client.Do(req)
				if err != nil {
					t.Fatalf("roundtrip: %v", err)
				}
				raw, _ := io.ReadAll(resp.Body)
				_ = resp.Body.Close()
				if resp.StatusCode != tc.wantStatus {
					t.Fatalf("status = %d, want %d (body=%s)", resp.StatusCode, tc.wantStatus, string(raw))
				}
				if resp.Header.Get(HeaderAirlockAction) != string(ActionBlock) {
					t.Fatalf("action header = %q, want block", resp.Header.Get(HeaderAirlockAction))
				}
				if resp.Header.Get("X-Linger-Privacy-Msg") != tc.wantReason {
					t.Fatalf("reason header = %q, want %q", resp.Header.Get("X-Linger-Privacy-Msg"), tc.wantReason)
				}
				assertNoSecretLeaked(t, "response body", string(raw))
			})
		}

		if got := upstreamCalls.Load(); got != 0 {
			t.Fatalf("blocked query requests reached upstream %d times, want 0", got)
		}
		assertNoSecretLeaked(t, "slog output", logBuf.String())
		auditJSON, _ := json.Marshal(audit.Recent(50))
		assertNoSecretLeaked(t, "audit store", string(auditJSON))
	})

	t.Run("AirlockHandler", func(t *testing.T) {
		t.Parallel()
		var upstreamCalls atomic.Int32
		var logBuf bytes.Buffer
		audit := NewAuditStore(64)
		handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			w.WriteHeader(http.StatusOK)
		}), AirlockConfig{
			Detector:  NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
			Policy:    NewPolicyEngine(DefaultPolicyConfig()),
			Vault:     NewVault(VaultConfig{}),
			AuditSink: audit,
			Logger:    slog.New(slog.NewJSONHandler(&logBuf, nil)),
		})

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				var bodyReader io.Reader
				if tc.body != "" {
					bodyReader = strings.NewReader(tc.body)
				}
				req := httptest.NewRequest(tc.method, tc.target, bodyReader)
				if tc.body != "" {
					req.Header.Set("Content-Type", "application/json")
				}
				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)
				if rec.Code != tc.wantStatus {
					t.Fatalf("status = %d, want %d (body=%s)", rec.Code, tc.wantStatus, rec.Body.String())
				}
				if rec.Header().Get(HeaderAirlockAction) != string(ActionBlock) {
					t.Fatalf("action header = %q, want block", rec.Header().Get(HeaderAirlockAction))
				}
				if rec.Header().Get("X-Linger-Privacy-Msg") != tc.wantReason {
					t.Fatalf("reason header = %q, want %q", rec.Header().Get("X-Linger-Privacy-Msg"), tc.wantReason)
				}
				assertNoSecretLeaked(t, "handler response", rec.Body.String())
			})
		}

		if got := upstreamCalls.Load(); got != 0 {
			t.Fatalf("blocked query requests reached handler upstream %d times, want 0", got)
		}
		assertNoSecretLeaked(t, "handler slog output", logBuf.String())
		auditJSON, _ := json.Marshal(audit.Recent(50))
		assertNoSecretLeaked(t, "handler audit store", string(auditJSON))
	})
}

func TestAirlockAllowsBenignReadOnlyProbesAndBetaQueryAndRespectsPolicyOff(t *testing.T) {
	t.Parallel()

	var upstreamCalls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodHead {
			w.WriteHeader(http.StatusOK)
			return
		}
		_, _ = io.WriteString(w, `{"data":[{"id":"gpt-5"}],"content":[{"type":"text","text":"ok"}]}`)
	}))
	defer upstream.Close()

	rt := NewAirlockRoundTripper(upstream.Client().Transport, AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   NewPolicyEngine(DefaultPolicyConfig()),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	client := &http.Client{Transport: rt}

	for _, tc := range []struct {
		method string
		target string
		body   string
	}{
		{http.MethodGet, "/v1/models", ""},
		{http.MethodHead, "/v1/models", ""},
		{http.MethodGet, "/v1/models?limit=20&kind=chat", ""},
		{http.MethodPost, "/v1/messages?beta=true", `{"model":"claude-sonnet-4-5","messages":[{"role":"user","content":"hello"}]}`},
	} {
		var bodyReader io.Reader
		if tc.body != "" {
			bodyReader = strings.NewReader(tc.body)
		}
		req, err := http.NewRequest(tc.method, upstream.URL+tc.target, bodyReader)
		if err != nil {
			t.Fatalf("new request %s %s: %v", tc.method, tc.target, err)
		}
		if tc.body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("do %s %s: %v", tc.method, tc.target, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("%s %s status = %d, want 200 (body=%s)", tc.method, tc.target, resp.StatusCode, string(raw))
		}
	}
	if got := upstreamCalls.Load(); got != 4 {
		t.Fatalf("benign requests reached upstream %d times, want 4", got)
	}

	// Oversized query string fails closed with 413.
	smallHandler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Errorf("oversized query unexpectedly reached upstream")
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector:        NewHybridDetector(DetectorConfig{}),
		Policy:          NewPolicyEngine(DefaultPolicyConfig()),
		Vault:           NewVault(VaultConfig{}),
		Logger:          slog.New(slog.NewJSONHandler(io.Discard, nil)),
		MaxPayloadBytes: 32,
	})
	rec := httptest.NewRecorder()
	smallHandler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/models?x="+strings.Repeat("a", 64), nil))
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized query status = %d, want 413", rec.Code)
	}

	// PolicyModeOff stays pass-through.
	offPolicy := DefaultPolicyConfig()
	offPolicy.Mode = PolicyModeOff
	var offCalls atomic.Int32
	offHandler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		offCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{}),
		Policy:   NewPolicyEngine(offPolicy),
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})
	offRec := httptest.NewRecorder()
	offHandler.ServeHTTP(offRec, httptest.NewRequest(http.MethodGet, "/v1/chat/completions?leaked="+testFakeAWSKey(), nil))
	if offRec.Code != http.StatusOK || offCalls.Load() != 1 {
		t.Fatalf("PolicyModeOff status=%d calls=%d, want 200 and 1", offRec.Code, offCalls.Load())
	}
}

func TestAirlockQueryGuardEnforcesOrgRegexPolicy(t *testing.T) {
	t.Parallel()

	engine := NewPolicyEngine(DefaultPolicyConfig())
	if err := engine.SetOrgPolicy(&OrgPolicy{
		Version: "v1",
		MinMode: PolicyModeStandard,
		RegexRules: []OrgRegexRule{
			{ID: "contract-id", Name: "Contract ID", Pattern: `\bHT-\d{4}-\d{6}\b`, Category: "CONTRACT_ID"},
		},
		RequiredBlockCategories: []EntityCategory{"CONTRACT_ID"},
	}); err != nil {
		t.Fatalf("SetOrgPolicy: %v", err)
	}

	var upstreamCalls atomic.Int32
	handler := NewAirlockHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}), AirlockConfig{
		Detector: NewHybridDetector(DetectorConfig{EnableHighEntropy: true}),
		Policy:   engine,
		Vault:    NewVault(VaultConfig{}),
		Logger:   slog.New(slog.NewJSONHandler(io.Discard, nil)),
	})

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/v1/models?ref=HT-2026-123456", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("org-matched query reached upstream %d times, want 0", upstreamCalls.Load())
	}
	if strings.Contains(rec.Body.String(), "HT-2026-123456") {
		t.Fatalf("response leaked org-matched contract id: %s", rec.Body.String())
	}
}
