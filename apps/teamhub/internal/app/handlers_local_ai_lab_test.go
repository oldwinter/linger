package app

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/benchmark"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
)

func newLocalAiLabTestApp(nodeServicesURL, token string) *App {
	return &App{
		cfg: config.Config{
			NodeServicesURL:           nodeServicesURL,
			NodeServicesInternalToken: token,
		},
		logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		benchmarkHandler: benchmark.NewHandler(benchmark.NewService(benchmark.NewMemoryRepository())),
		localAiLab:       localailab.NewService(nil),
	}
}

func localAiTestContext(method, path string, body any, params gin.Params) (*gin.Context, *httptest.ResponseRecorder) {
	recorder := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(recorder)
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	c.Request = req
	c.Params = params
	c.Set("request_id", "local-ai-lab-test")
	c.Set(principalKey, principal{Session: spaceTestSession()})
	return c, recorder
}

func TestLocalAiLabBenchmarkHandlersRoundTrip(t *testing.T) {
	application := newLocalAiLabTestApp("", "")

	submitBody := map[string]any{
		"schema_version":                 "1.0",
		"opt_in":                         true,
		"hardware_fingerprint":           "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		"hardware_class":                 "apple_silicon_uma",
		"gpu_model":                      "Apple M4 Max",
		"memory_total_gb":                64,
		"vram_total_gb":                  64,
		"model_id":                       "qwen2.5-coder:14b",
		"quant":                          "Q4_K_M",
		"engine":                         "mlx",
		"context_window":                 32768,
		"slots":                          1,
		"prefill_tok_s":                  412.0,
		"decode_tok_s":                   68.4,
		"ttft_ms":                        145.0,
		"stability_score":                94.5,
		"throughput_retention_pct":       97.0,
		"thermal_throttled":              false,
		"json_schema_compliance_pct":     96.0,
		"tool_call_fidelity_pct":         95.0,
		"long_context_degradation_ratio": 0.92,
		"agent_composite_score":          91.0,
	}
	c, rec := localAiTestContext(http.MethodPost, "/v0/local-benchmarks/submissions", submitBody, nil)
	application.submitLocalBenchmark(c)
	if rec.Code != http.StatusCreated {
		t.Fatalf("submit status=%d body=%s", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodGet, "/v0/local-benchmarks/leaderboard?model_id=qwen2.5-coder:14b", nil, nil)
	application.getLocalBenchmarkLeaderboard(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("leaderboard status=%d body=%s", rec.Code, rec.Body.String())
	}
	var leaderboard struct {
		Total int `json:"total"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &leaderboard); err != nil {
		t.Fatalf("decode leaderboard: %v", err)
	}
	if leaderboard.Total != 1 {
		t.Fatalf("leaderboard total=%d want 1 (body=%s)", leaderboard.Total, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodGet, "/v0/local-benchmarks/recommendations?gpu_model=Apple+M4+Max&memory_gb=64", nil, nil)
	application.getLocalBenchmarkRecommendations(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("recommendations status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestLocalAiLabComputeMeshAndPrivacyRouterPersistence(t *testing.T) {
	var seenPaths []string
	var seenAuth string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPaths = append(seenPaths, r.Method+" "+r.URL.RequestURI())
		seenAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/internal/v1/hybrid-router/overview":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"savings": map[string]any{
					"monthKey":                "2026-12",
					"referenceModelId":        r.URL.Query().Get("reference_model_id"),
					"month_saved_usd":         18.42,
					"total_saved_tokens":      120000,
					"local_offload_ratio_pct": 81.5,
					"month_cloud_spent_usd":   2.1,
					"total_local_calls":       44,
					"total_cloud_calls":       10,
					"total_escalated_calls":   2,
					"per_task":                []any{},
					"updated_at":              "2026-12-03T00:00:00Z",
				},
				"pricing_models": []any{
					map[string]any{"modelId": "gpt-5", "displayName": "GPT-5", "inputUsdPerMillion": 2.5, "outputUsdPerMillion": 10.0},
				},
			})
		case "/internal/v1/hybrid-router/savings/reference-model":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"monthKey":         "2026-12",
				"referenceModelId": "gpt-5",
				"month_saved_usd":  12.5,
			})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		}
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")

	// Compute mesh game mode toggles persist across requests even when daemon is offline.
	meshParams := gin.Params{{Key: "computerId", Value: "comp_1"}}
	c, rec := localAiTestContext(http.MethodPut, "/v0/local-computers/comp_1/compute-mesh/game-mode", map[string]any{"enabled": false}, meshParams)
	application.setLocalComputerComputeMeshGameMode(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("set game mode status=%d body=%s", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodGet, "/v0/local-computers/comp_1/compute-mesh", nil, meshParams)
	application.getLocalComputerComputeMesh(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("get compute mesh status=%d body=%s", rec.Code, rec.Body.String())
	}
	var meshResp struct {
		GameMode struct {
			Enabled bool   `json:"enabled"`
			State   string `json:"state"`
		} `json:"game_mode"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &meshResp); err != nil {
		t.Fatalf("decode mesh: %v", err)
	}
	if meshResp.GameMode.Enabled || meshResp.GameMode.State != "disabled" {
		t.Fatalf("unexpected game mode: %+v", meshResp.GameMode)
	}

	// Privacy Router policy + glossary + hybrid routing + savings model persistence & upstream forwarding.
	prParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}
	c, rec = localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/policy", map[string]any{
		"mode":                       "strict",
		"max_high_risk_before_block": 0,
	}, prParams)
	application.updatePrivacyRouterPolicy(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("update policy status=%d body=%s", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/glossary", map[string]any{
		"entries": []map[string]any{
			{"term": "Project Titan", "category": "PROJECT_CODENAME", "placeholder": "[PROJECT_TITAN]"},
		},
	}, prParams)
	application.updatePrivacyRouterGlossary(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("update glossary status=%d body=%s", rec.Code, rec.Body.String())
	}

	routeParams := append(gin.Params{}, prParams...)
	routeParams = append(routeParams, gin.Param{Key: "taskKind", Value: "meeting_notes"})
	c, rec = localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/routing/meeting_notes", map[string]any{
		"tier": "local_only",
	}, routeParams)
	application.updateHybridRoutingPolicy(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("update routing status=%d body=%s", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/savings/reference-model", map[string]any{
		"model_id": "gpt-5",
	}, prParams)
	application.setSavingsReferenceModel(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("set reference model status=%d body=%s", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router", nil, prParams)
	application.getPrivacyRouterOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("get privacy router overview status=%d body=%s", rec.Code, rec.Body.String())
	}
	var overview struct {
		Policy struct {
			Mode string `json:"mode"`
		} `json:"policy"`
		Glossary []struct {
			Term string `json:"term"`
		} `json:"glossary"`
		Savings struct {
			ReferenceModelID string  `json:"referenceModelId"`
			MonthSavedUSD    float64 `json:"month_saved_usd"`
		} `json:"savings"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &overview); err != nil {
		t.Fatalf("decode overview: %v", err)
	}
	if overview.Policy.Mode != "strict" || len(overview.Glossary) != 1 || overview.Glossary[0].Term != "Project Titan" {
		t.Fatalf("unexpected persisted overview: %+v", overview)
	}
	if overview.Savings.ReferenceModelID != "gpt-5" || overview.Savings.MonthSavedUSD != 18.42 {
		t.Fatalf("expected live hybrid-router savings, got %+v", overview.Savings)
	}
	if seenAuth != "Bearer secret-token" {
		t.Fatalf("expected bearer token forwarded to node-services, got %q", seenAuth)
	}
	if len(seenPaths) < 3 {
		t.Fatalf("expected hybrid-router upstream calls, got %v", seenPaths)
	}

	// Wrong tenant is rejected with 404.
	badParams := gin.Params{{Key: "tenantId", Value: "tenant_other"}, {Key: "computerId", Value: "comp_1"}}
	c, rec = localAiTestContext(http.MethodGet, "/v0/tenants/tenant_other/local-computers/comp_1/privacy-router", nil, badParams)
	application.getPrivacyRouterOverview(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("wrong tenant status=%d want 404", rec.Code)
	}
}

func TestLocalAiLabProxiesForwardToNodeServices(t *testing.T) {
	var lastMethod, lastURI, lastAuth, lastBody string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastMethod = r.Method
		lastURI = r.URL.RequestURI()
		lastAuth = r.Header.Get("Authorization")
		raw, _ := io.ReadAll(r.Body)
		lastBody = string(raw)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"proxied":true}`))
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")

	cases := []struct {
		name         string
		method       string
		publicPath   string
		expectedPath string
		body         any
		handler      func(*gin.Context)
	}{
		{
			name:         "local-arena scoreboard",
			method:       http.MethodGet,
			publicPath:   "/v0/local-arena/scoreboard?limit=5",
			expectedPath: "/internal/v1/local-arena/scoreboard?limit=5",
			handler:      application.proxyLocalArenaRoute,
		},
		{
			name:         "lora-forge create job",
			method:       http.MethodPost,
			publicPath:   "/v0/lora-forge/jobs",
			expectedPath: "/internal/v1/lora-forge/jobs",
			body:         map[string]any{"baseModel": "qwen2.5:7b"},
			handler:      application.proxyLoraForgeRoute,
		},
		{
			name:         "voice-companion coach state",
			method:       http.MethodGet,
			publicPath:   "/v1/voice-companion/meeting-coach/state?sessionId=s1",
			expectedPath: "/v1/voice-companion/meeting-coach/state?sessionId=s1",
			handler:      application.proxyVoiceCompanionRoute,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c, rec := localAiTestContext(tc.method, tc.publicPath, tc.body, nil)
			tc.handler(c)
			if rec.Code != http.StatusCreated {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
			if lastMethod != tc.method || lastURI != tc.expectedPath {
				t.Fatalf("upstream got %s %s want %s %s", lastMethod, lastURI, tc.method, tc.expectedPath)
			}
			if lastAuth != "Bearer internal-secret" {
				t.Fatalf("upstream auth=%q", lastAuth)
			}
			if tc.body != nil && lastBody == "" {
				t.Fatalf("expected forwarded request body")
			}
		})
	}

	// Unconfigured node-services returns 503 with standard error envelope.
	unconfigured := newLocalAiLabTestApp("", "")
	c, rec := localAiTestContext(http.MethodGet, "/v0/local-arena/scoreboard", nil, nil)
	unconfigured.proxyLocalArenaRoute(c)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured status=%d want 503", rec.Code)
	}
}
