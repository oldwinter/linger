package app

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/benchmark"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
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

func stubLocalAiLabAccess(
	t *testing.T,
	computers map[string]agentruntimestate.LocalComputer,
	ownerAccountID string,
) {
	t.Helper()
	prevComp := lookupLocalAiComputer
	prevOwner := lookupLocalAiHostOwnerAccount
	lookupLocalAiComputer = func(_ context.Context, _ *App, computerID string) (agentruntimestate.LocalComputer, error) {
		if computers == nil {
			return agentruntimestate.LocalComputer{}, errLocalAiComputersUnavailable
		}
		comp, ok := computers[computerID]
		if !ok {
			return agentruntimestate.LocalComputer{}, agentruntimestate.ErrNotFound
		}
		return comp, nil
	}
	lookupLocalAiHostOwnerAccount = func(_ context.Context, _ *App) (string, error) {
		if ownerAccountID == "" {
			return "", errLocalAiHostOwnerUnavailable
		}
		return ownerAccountID, nil
	}
	t.Cleanup(func() {
		lookupLocalAiComputer = prevComp
		lookupLocalAiHostOwnerAccount = prevOwner
	})
}

func localAiTestSessionFor(accountID, actorID, tenantID string) store.GetActiveSessionRow {
	return store.GetActiveSessionRow{
		ID:               "session_" + actorID,
		AccountID:        accountID,
		Email:            actorID + "@example.com",
		AccountCreatedAt: pgtype.Timestamptz{Time: time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC), Valid: true},
		HumanActorID:     actorID,
		HumanTenantID:    tenantID,
		HumanDisplayName: actorID,
	}
}

func localAiTestContextWithSession(
	method, path string,
	body any,
	params gin.Params,
	session store.GetActiveSessionRow,
) (*gin.Context, *httptest.ResponseRecorder) {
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
	c.Set(principalKey, principal{Session: session})
	return c, recorder
}

func localAiTestContext(method, path string, body any, params gin.Params) (*gin.Context, *httptest.ResponseRecorder) {
	return localAiTestContextWithSession(method, path, body, params, spaceTestSession())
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
				"runtime_availability": map[string]any{
					"local_available":     true,
					"cloud_available":     true,
					"airlock_operational": true,
					"local_engine":        "mlx",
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
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID: "comp_1",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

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

	// Privacy Router policy + glossary + savings model persistence & upstream forwarding.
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
	if strings.Contains(rec.Body.String(), `"routing_policies"`) {
		t.Fatalf("privacy router overview must not include retired routing_policies: %s", rec.Body.String())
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
		RuntimeAvailability struct {
			LocalAvailable     bool   `json:"local_available"`
			CloudAvailable     bool   `json:"cloud_available"`
			AirlockOperational bool   `json:"airlock_operational"`
			LocalEngine        string `json:"local_engine"`
		} `json:"runtime_availability"`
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
	if !overview.RuntimeAvailability.LocalAvailable || !overview.RuntimeAvailability.AirlockOperational || overview.RuntimeAvailability.LocalEngine != "mlx" {
		t.Fatalf("expected forwarded runtime_availability, got %+v", overview.RuntimeAvailability)
	}
	if seenAuth != "Bearer secret-token" {
		t.Fatalf("expected bearer token forwarded to node-services, got %q", seenAuth)
	}
	if len(seenPaths) < 2 {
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
	stubLocalAiLabAccess(t, nil, "account_alice")

	cases := []struct {
		name         string
		method       string
		publicPath   string
		expectedPath string
		body         any
		handler      func(*gin.Context)
	}{
		{
			name:         "local-arena debates",
			method:       http.MethodPost,
			publicPath:   "/v0/local-arena/debates",
			expectedPath: "/internal/v1/local-arena/debates",
			body:         map[string]any{"topic": "Ship it?"},
			handler:      application.proxyLocalArenaRoute,
		},
		{
			name:         "voice-companion coach state",
			method:       http.MethodGet,
			publicPath:   "/v1/voice-companion/meeting-coach/state?sessionId=s1",
			expectedPath: "/v1/voice-companion/meeting-coach/state?sessionId=s1",
			handler:      application.proxyVoiceCompanionRoute,
		},
		{
			name:         "voice-companion latest briefing without audio",
			method:       http.MethodGet,
			publicPath:   "/v1/voice-companion/briefings/latest?includeAudio=false",
			expectedPath: "/v1/voice-companion/briefings/latest?includeAudio=false",
			handler:      application.proxyVoiceCompanionRoute,
		},
		{
			name:         "voice-companion audio transcribe",
			method:       http.MethodPost,
			publicPath:   "/v1/voice-companion/audio/transcribe",
			expectedPath: "/v1/voice-companion/audio/transcribe",
			body:         map[string]any{"audio_wav_base64": "UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA="},
			handler:      application.proxyVoiceCompanionRoute,
		},
		{
			name:         "voice-companion dj speak",
			method:       http.MethodPost,
			publicPath:   "/v1/voice-companion/dj/speak",
			expectedPath: "/v1/voice-companion/dj/speak",
			body:         map[string]any{"event_kind": "done", "summary": "Build finished"},
			handler:      application.proxyVoiceCompanionRoute,
		},
		{
			name:         "voice-companion voice role assignment",
			method:       http.MethodPut,
			publicPath:   "/v1/voice-companion/voices/assignments/podcast_host",
			expectedPath: "/v1/voice-companion/voices/assignments/podcast_host",
			body:         map[string]any{"profileId": "vp_1"},
			handler:      application.proxyVoiceCompanionRoute,
		},
		{
			name:         "voice-companion meeting coach quiet mode",
			method:       http.MethodPost,
			publicPath:   "/v1/voice-companion/meeting-coach/mode",
			expectedPath: "/v1/voice-companion/meeting-coach/mode",
			body:         map[string]any{"quietMode": true},
			handler:      application.proxyVoiceCompanionRoute,
		},
		{
			name:         "voice-companion meeting coach card pin",
			method:       http.MethodPost,
			publicPath:   "/v1/voice-companion/meeting-coach/cards/card_1/pin",
			expectedPath: "/v1/voice-companion/meeting-coach/cards/card_1/pin",
			body:         map[string]any{"pinned": true},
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
	c, rec := localAiTestContext(http.MethodPost, "/v0/local-arena/debates", map[string]any{"topic": "hi"}, nil)
	unconfigured.proxyLocalArenaRoute(c)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("unconfigured status=%d want 503", rec.Code)
	}
}

func TestVoiceCompanionProxyStreamsBinaryWavWithRangeHeaders(t *testing.T) {
	// Include arbitrary binary bytes (0x00, 0x80, 0xff) to verify zero payload corruption.
	fullAudio := []byte{
		'R', 'I', 'F', 'F', 0x24, 0x00, 0x00, 0x00,
		'W', 'A', 'V', 'E', 0x00, 0x7f, 0x80, 0xff,
		0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04,
	}

	var seenRange, seenIfRange, seenPath string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenPath = r.URL.RequestURI()
		seenRange = r.Header.Get("Range")
		seenIfRange = r.Header.Get("If-Range")
		w.Header().Set("Content-Type", "audio/wav")
		w.Header().Set("Accept-Ranges", "bytes")
		if seenRange == "bytes=8-19" {
			slice := fullAudio[8:20]
			w.Header().Set("Content-Range", "bytes 8-19/24")
			w.Header().Set("Content-Length", "12")
			w.WriteHeader(http.StatusPartialContent)
			_, _ = w.Write(slice)
			return
		}
		w.Header().Set("Content-Length", "24")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(fullAudio)
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	stubLocalAiLabAccess(t, nil, "account_alice")

	// Full 200 audio/wav stream.
	c, rec := localAiTestContext(http.MethodGet, "/v1/voice-companion/briefings/brief_42/chapters/0/audio", nil, nil)
	application.proxyVoiceCompanionRoute(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("full audio status=%d want 200", rec.Code)
	}
	if seenPath != "/v1/voice-companion/briefings/brief_42/chapters/0/audio" {
		t.Fatalf("upstream path=%q", seenPath)
	}
	if got := rec.Header().Get("Content-Type"); got != "audio/wav" {
		t.Fatalf("Content-Type=%q want audio/wav", got)
	}
	if got := rec.Header().Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("Accept-Ranges=%q want bytes", got)
	}
	if !bytes.Equal(rec.Body.Bytes(), fullAudio) {
		t.Fatalf("full binary payload mismatch: got %x want %x", rec.Body.Bytes(), fullAudio)
	}

	// Partial 206 Range request with If-Range.
	c, rec = localAiTestContext(http.MethodGet, "/v1/voice-companion/briefings/brief_42/chapters/2/audio", nil, nil)
	c.Request.Header.Set("Range", "bytes=8-19")
	c.Request.Header.Set("If-Range", `"etag-v1"`)
	application.proxyVoiceCompanionRoute(c)
	if rec.Code != http.StatusPartialContent {
		t.Fatalf("partial audio status=%d want 206", rec.Code)
	}
	if seenRange != "bytes=8-19" || seenIfRange != `"etag-v1"` {
		t.Fatalf("forwarded Range=%q If-Range=%q", seenRange, seenIfRange)
	}
	if got := rec.Header().Get("Content-Range"); got != "bytes 8-19/24" {
		t.Fatalf("Content-Range=%q want bytes 8-19/24", got)
	}
	if got := rec.Header().Get("Accept-Ranges"); got != "bytes" {
		t.Fatalf("Accept-Ranges=%q want bytes", got)
	}
	if !bytes.Equal(rec.Body.Bytes(), fullAudio[8:20]) {
		t.Fatalf("partial binary payload mismatch: got %x want %x", rec.Body.Bytes(), fullAudio[8:20])
	}
}

func TestLocalAiLabRejectsCrossUserIDORAndNonHostOwnerProxies(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	aliceSession := spaceTestSession()
	bobSession := localAiTestSessionFor("account_bob", "actor_bob", "tenant_space")
	otherTenantSession := localAiTestSessionFor("account_carol", "actor_carol", "tenant_other")

	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_alice": {
			ComputerID: "comp_alice",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_bob": {
			ComputerID: "comp_bob",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_bob"},
		},
	}, "account_alice")

	// Alice seeds her computer's compute mesh and privacy router state.
	meshAlice := gin.Params{{Key: "computerId", Value: "comp_alice"}}
	c, rec := localAiTestContextWithSession(http.MethodPut, "/v0/local-computers/comp_alice/compute-mesh/game-mode", map[string]any{"enabled": true}, meshAlice, aliceSession)
	application.setLocalComputerComputeMeshGameMode(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice set game mode status=%d body=%s", rec.Code, rec.Body.String())
	}

	prAlice := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_alice"}}
	c, rec = localAiTestContextWithSession(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router/policy", map[string]any{"mode": "strict"}, prAlice, aliceSession)
	application.updatePrivacyRouterPolicy(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice update policy status=%d body=%s", rec.Code, rec.Body.String())
	}
	c, rec = localAiTestContextWithSession(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router/glossary", map[string]any{
		"entries": []map[string]any{{"term": "TopSecretCodename", "category": "PROJECT_CODENAME", "placeholder": "[CODENAME]"}},
	}, prAlice, aliceSession)
	application.updatePrivacyRouterGlossary(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice update glossary status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Bob (same tenant, different owner) must get 403 on all of Alice's computer routes
	// and must not read Alice's glossary or overwrite Alice's Airlock policy.
	idorCases := []struct {
		name    string
		method  string
		path    string
		body    any
		params  gin.Params
		handler func(*gin.Context)
	}{
		{"compute mesh get", http.MethodGet, "/v0/local-computers/comp_alice/compute-mesh", nil, meshAlice, application.getLocalComputerComputeMesh},
		{"compute mesh game mode", http.MethodPut, "/v0/local-computers/comp_alice/compute-mesh/game-mode", map[string]any{"enabled": false}, meshAlice, application.setLocalComputerComputeMeshGameMode},
		{"privacy router overview", http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router", nil, prAlice, application.getPrivacyRouterOverview},
		{"privacy router policy", http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router/policy", map[string]any{"mode": "off"}, prAlice, application.updatePrivacyRouterPolicy},
		{"privacy router compare", http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router/compare", map[string]any{"text": "hello"}, prAlice, application.comparePrivacyRouterClassifiers},
		{"privacy router glossary", http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router/glossary", map[string]any{"entries": []any{}}, prAlice, application.updatePrivacyRouterGlossary},
		{"privacy router purge vault", http.MethodDelete, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router/sessions/s1/vault", nil, append(gin.Params{}, append(prAlice, gin.Param{Key: "sessionId", Value: "s1"})...), application.purgePrivacyRouterSessionVault},
		{"privacy router submit decision", http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router/decisions/d1", map[string]any{"choice": "allow"}, append(gin.Params{}, append(prAlice, gin.Param{Key: "decisionId", Value: "d1"})...), application.submitPrivacyRouterDecision},
		{"savings reference model", http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router/savings/reference-model", map[string]any{"model_id": "gpt-5"}, prAlice, application.setSavingsReferenceModel},
	}
	for _, tc := range idorCases {
		t.Run("idor_"+tc.name, func(t *testing.T) {
			c, rec := localAiTestContextWithSession(tc.method, tc.path, tc.body, tc.params, bobSession)
			tc.handler(c)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("bob %s status=%d want 403 (body=%s)", tc.name, rec.Code, rec.Body.String())
			}
		})
	}

	// Cross-tenant access to comp_alice returns 404.
	c, rec = localAiTestContextWithSession(http.MethodGet, "/v0/local-computers/comp_alice/compute-mesh", nil, meshAlice, otherTenantSession)
	application.getLocalComputerComputeMesh(c)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant compute mesh status=%d want 404", rec.Code)
	}

	// Verify Alice's policy and glossary were never overwritten by Bob.
	c, rec = localAiTestContextWithSession(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_alice/privacy-router", nil, prAlice, aliceSession)
	application.getPrivacyRouterOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("alice overview status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte("TopSecretCodename")) || !bytes.Contains(rec.Body.Bytes(), []byte(`"mode":"strict"`)) {
		t.Fatalf("alice privacy router config was unexpectedly modified: %s", rec.Body.String())
	}

	// Reset counter after Alice's authorized overview call, then verify non-host-owner Bob
	// cannot invoke deployment-global proxies or global Hybrid Router writes with internal token.
	upstreamHits.Store(0)
	prBob := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_bob"}}
	globalCases := []struct {
		name    string
		method  string
		path    string
		body    any
		params  gin.Params
		handler func(*gin.Context)
	}{
		{"local-arena proxy", http.MethodPost, "/v0/local-arena/debates", map[string]any{"prompt": "hi"}, nil, application.proxyLocalArenaRoute},
		{"local-arena stream proxy", http.MethodPost, "/v0/local-arena/debates/stream", map[string]any{"prompt": "hi"}, nil, application.proxyLocalArenaStreamRoute},
		{"voice-companion proxy", http.MethodGet, "/v1/voice-companion/voices", nil, nil, application.proxyVoiceCompanionRoute},
		{"savings reference global write", http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_bob/privacy-router/savings/reference-model", map[string]any{"model_id": "gpt-5"}, prBob, application.setSavingsReferenceModel},
	}
	for _, tc := range globalCases {
		t.Run("non_host_"+tc.name, func(t *testing.T) {
			c, rec := localAiTestContextWithSession(tc.method, tc.path, tc.body, tc.params, bobSession)
			tc.handler(c)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("non-host %s status=%d want 403 (body=%s)", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
	if hits := upstreamHits.Load(); hits != 0 {
		t.Fatalf("non-host requests reached node-services %d times, want 0", hits)
	}
}

func TestLocalAiLabProxyBlocksPathInjectionAndRedirects(t *testing.T) {
	var redirectTargetHits atomic.Int32
	redirectTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectTargetHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer redirectTarget.Close()

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.URL.Path == "/internal/v1/local-arena/debates" {
			http.Redirect(w, r, redirectTarget.URL+"/steal", http.StatusFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	stubLocalAiLabAccess(t, nil, "account_alice")

	injected := []struct {
		name    string
		method  string
		rawURL  string
		handler func(*gin.Context)
	}{
		{"encoded query in arena path", http.MethodPost, "/v0/local-arena/debates/id1%3Fadmin=true", application.proxyLocalArenaRoute},
		{"encoded fragment in arena path", http.MethodPost, "/v0/local-arena/debates/id1%23frag", application.proxyLocalArenaRoute},
		{"encoded slash traversal in arena path", http.MethodPost, "/v0/local-arena/..%2F..%2Finternal/debates", application.proxyLocalArenaRoute},
		{"dotdot traversal in arena path", http.MethodPost, "/v0/local-arena/debates/../admin/run", application.proxyLocalArenaRoute},
		{"encoded backslash in voice companion", http.MethodDelete, "/v1/voice-companion/voices/bad%5cpath", application.proxyVoiceCompanionRoute},
		{"encoded dot in voice companion", http.MethodDelete, "/v1/voice-companion/voices/%2e%2e", application.proxyVoiceCompanionRoute},
	}
	for _, tc := range injected {
		t.Run(tc.name, func(t *testing.T) {
			c, rec := localAiTestContext(tc.method, tc.rawURL, nil, nil)
			tc.handler(c)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s status=%d want 400 (body=%s)", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
	if hits := upstreamHits.Load(); hits != 0 {
		t.Fatalf("injected proxy paths reached upstream %d times, want 0", hits)
	}

	// Upstream 3xx redirect must be refused and never followed to another host.
	c, rec := localAiTestContext(http.MethodPost, "/v0/local-arena/debates", map[string]any{"topic": "hi"}, nil)
	application.proxyLocalArenaRoute(c)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("redirecting upstream status=%d want 503 (body=%s)", rec.Code, rec.Body.String())
	}
	if hits := redirectTargetHits.Load(); hits != 0 {
		t.Fatalf("redirect target received %d requests, want 0", hits)
	}
}

func TestLocalAiLabHostOwnerLookupFailsClosedWithoutSessionsService(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	if _, err := lookupLocalAiHostOwnerAccount(context.Background(), application); !errors.Is(err, errLocalAiHostOwnerUnavailable) {
		t.Fatalf("lookupLocalAiHostOwnerAccount err=%v want %v", err, errLocalAiHostOwnerUnavailable)
	}

	c, rec := localAiTestContext(http.MethodPost, "/v0/local-arena/debates", map[string]any{"prompt": "hi"}, nil)
	application.proxyLocalArenaRoute(c)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("proxy without sessions service status=%d want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	if hits := upstreamHits.Load(); hits != 0 {
		t.Fatalf("upstream received %d requests when sessions service is nil, want 0", hits)
	}
}

func TestLocalAiLabAudioProxySetsNoSniffAndCapsResponseSize(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/voice-companion/briefings/b1/chapters/0/audio":
			w.Header().Set("Content-Type", "audio/wav")
			w.Header().Set("Accept-Ranges", "bytes")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("RIFFmockwav"))
		case "/v1/voice-companion/briefings/b1/chapters/1/audio":
			w.Header().Set("Content-Type", "audio/wav")
			w.Header().Set("Content-Length", "33554432") // 32 MiB > 24 MiB cap
			w.WriteHeader(http.StatusOK)
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	stubLocalAiLabAccess(t, nil, "account_alice")

	// Normal audio stream sets X-Content-Type-Options: nosniff and Cache-Control: no-store.
	c, rec := localAiTestContext(http.MethodGet, "/v1/voice-companion/briefings/b1/chapters/0/audio", nil, nil)
	application.proxyVoiceCompanionRoute(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("audio proxy status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("X-Content-Type-Options=%q want nosniff", rec.Header().Get("X-Content-Type-Options"))
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("Cache-Control=%q want no-store", rec.Header().Get("Cache-Control"))
	}
	if rec.Body.String() != "RIFFmockwav" {
		t.Fatalf("unexpected audio body: %q", rec.Body.String())
	}

	// Upstream declaring > 24 MiB audio payload is rejected with 502.
	cHuge, recHuge := localAiTestContext(http.MethodGet, "/v1/voice-companion/briefings/b1/chapters/1/audio", nil, nil)
	application.proxyVoiceCompanionRoute(cHuge)
	if recHuge.Code != http.StatusBadGateway {
		t.Fatalf("oversized audio proxy status=%d want 502 (body=%s)", recHuge.Code, recHuge.Body.String())
	}
}

func TestLocalAiLabWriteEndpointsBoundRequestBodies(t *testing.T) {
	application := newLocalAiLabTestApp("", "")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID: "comp_1",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	// 2 MiB JSON payload exceeds decodeJSON's 1 MiB MaxBytesReader limit.
	oversized := `{"pad":"` + strings.Repeat("a", 2<<20) + `"}`
	meshParams := gin.Params{{Key: "computerId", Value: "comp_1"}}
	prParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}
	decisionParams := append(append(gin.Params{}, prParams...), gin.Param{Key: "decisionId", Value: "dec_1"})

	cases := []struct {
		name    string
		method  string
		path    string
		params  gin.Params
		handler func(*gin.Context)
	}{
		{"compute mesh game mode", http.MethodPut, "/v0/local-computers/comp_1/compute-mesh/game-mode", meshParams, application.setLocalComputerComputeMeshGameMode},
		{"privacy router policy", http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/policy", prParams, application.updatePrivacyRouterPolicy},
		{"privacy router glossary", http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/glossary", prParams, application.updatePrivacyRouterGlossary},
		{"privacy router decision", http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/decisions/dec_1", decisionParams, application.submitPrivacyRouterDecision},
		{"savings reference model", http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/savings/reference-model", prParams, application.setSavingsReferenceModel},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			c, _ := gin.CreateTestContext(rec)
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(oversized))
			req.Header.Set("Content-Type", "application/json")
			c.Request = req
			c.Params = tc.params
			c.Set("request_id", "local-ai-lab-limit-test")
			c.Set(principalKey, principal{Session: spaceTestSession()})

			tc.handler(c)
			if rec.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("%s status=%d want 413 (body=%s)", tc.name, rec.Code, rec.Body.String())
			}
		})
	}
}

func TestLocalAiLabGlossaryEntryLimitAndPolicyUnknownFields(t *testing.T) {
	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID: "comp_1",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	prParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}
	tooMany := make([]map[string]any, localailab.MaxGlossaryEntries+1)
	for i := range tooMany {
		tooMany[i] = map[string]any{"term": "t", "category": "CUSTOM_TERM"}
	}
	c, rec := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/glossary", map[string]any{"entries": tooMany}, prParams)
	application.updatePrivacyRouterGlossary(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("oversized glossary count status=%d want 400 (body=%s)", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/policy", map[string]any{
		"mode":            "strict",
		"unexpected_blob": "reject-me",
	}, prParams)
	application.updatePrivacyRouterPolicy(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown policy patch field status=%d want 400 (body=%s)", rec.Code, rec.Body.String())
	}
	if hits := upstreamHits.Load(); hits != 0 {
		t.Fatalf("unknown policy patch reached upstream %d times, want 0", hits)
	}
}

func TestLocalAiLabProxyRejectsOversizedNonAudioResponse(t *testing.T) {
	oversizedJSON := bytes.Repeat([]byte("a"), localAiProxyMaxBodyBytes+64)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/internal/v1/local-arena/chunked" {
			// Force chunked transfer encoding without Content-Length so LimitReader+1 catches it.
			flusher, _ := w.(http.Flusher)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(oversizedJSON[:localAiProxyMaxBodyBytes/2])
			if flusher != nil {
				flusher.Flush()
			}
			_, _ = w.Write(oversizedJSON[localAiProxyMaxBodyBytes/2:])
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(oversizedJSON)
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	stubLocalAiLabAccess(t, nil, "account_alice")

	for _, path := range []string{"/v0/local-arena/debates", "/v0/local-arena/chunked"} {
		t.Run(path, func(t *testing.T) {
			c, rec := localAiTestContext(http.MethodGet, path, nil, nil)
			application.proxyLocalArenaRoute(c)
			if rec.Code != http.StatusBadGateway {
				t.Fatalf("%s status=%d want 502 (len=%d)", path, rec.Code, rec.Body.Len())
			}
			if !strings.Contains(rec.Body.String(), "UPSTREAM_PAYLOAD_TOO_LARGE") {
				t.Fatalf("%s expected UPSTREAM_PAYLOAD_TOO_LARGE, got %s", path, rec.Body.String())
			}
		})
	}
}

func TestGetLocalComputerMultimodalStatusLiveOfflineAndAuth(t *testing.T) {
	var upstreamHits atomic.Int32
	var failDispatch atomic.Bool
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.URL.Path != "/v1/tenants/tenant_space/owners/actor_alice/local-computers/comp_online/local-ai-control" {
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode request: %v", err)
		}
		if req["action"] != "local_media_status" {
			t.Errorf("action=%v want local_media_status", req["action"])
		}
		if failDispatch.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{
				"available":        true,
				"installed":        true,
				"running":          true,
				"attached":         false,
				"active_model":     "flux2-klein-4b",
				"idle_ttl_seconds": 60,
				"gateway_url":      "http://127.0.0.1:49152",
				"preset_availability": map[string]bool{
					"flux2-klein-4b": true,
					"z-image-turbo":  true,
				},
				"video": map[string]any{
					"installed":    false,
					"running":      false,
					"attached":     false,
					"active_model": "",
				},
				"arbiter": map[string]any{
					"safe_budget_bytes":             16642998272,
					"host_total_memory_bytes":       25769803776,
					"pinned_bytes":                  1395864371,
					"pinned_resident_bytes":         0,
					"pinned_resident_basis":         "measured",
					"pinned_active_models":          []string{},
					"onnx_resident_bytes":           750000000,
					"onnx_retrieval_resident_bytes": 750000000,
					"loaded_llm_bytes":              0,
					"active_multimodal_bytes":       11274289152,
					"yielded_to_modality":           "image",
					"yielded_models":                []string{"Qwen3.5-9B-MLX-4bit"},
					"active_leases":                 1,
					"exclusive_active":              false,
					"queued_waiters":                2,
				},
			},
		})
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_online": {
			ComputerID: "comp_online",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_offline": {
			ComputerID: "comp_offline",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	// 1. Online owned computer projects live arbiter + image + video status and strips gateway_url.
	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_online"}}
	c, rec := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-models/multimodal-status", nil, params)
	application.getLocalComputerMultimodalStatus(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("online status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "gateway_url") {
		t.Fatalf("response must strip internal gateway_url: %s", rec.Body.String())
	}
	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if body["online"] != true || body["available"] != true {
		t.Fatalf("expected online=true available=true, got %+v", body)
	}
	arbiter, ok := body["arbiter"].(map[string]any)
	if !ok || arbiter["yielded_to_modality"] != "image" || arbiter["queued_waiters"] != float64(2) {
		t.Fatalf("unexpected arbiter payload: %+v", body["arbiter"])
	}
	if arbiter["pinned_resident_bytes"] != float64(0) || arbiter["pinned_resident_basis"] != "measured" {
		t.Fatalf("expected projected pinned_resident_bytes=0 and pinned_resident_basis=measured, got %+v", arbiter)
	}
	if arbiter["onnx_retrieval_resident_bytes"] != float64(750000000) {
		t.Fatalf("expected projected onnx_retrieval_resident_bytes=750000000, got %+v", arbiter)
	}
	image, ok := body["image"].(map[string]any)
	if !ok || image["installed"] != true || image["active_model"] != "flux2-klein-4b" {
		t.Fatalf("unexpected image payload: %+v", body["image"])
	}

	// 2. Online computer gracefully falls back to available=false on dispatch error.
	failDispatch.Store(true)
	c, rec = localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-models/multimodal-status", nil, params)
	application.getLocalComputerMultimodalStatus(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("dispatch fallback status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	body = nil
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("unmarshal fallback: %v", err)
	}
	if body["online"] != true || body["available"] != false {
		t.Fatalf("expected online=true available=false, got %+v", body)
	}
	hitsBeforeOffline := upstreamHits.Load()

	// 3. Offline computer returns online=false, available=false without touching upstream.
	offlineParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_offline"}}
	c, rec = localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_offline/local-models/multimodal-status", nil, offlineParams)
	application.getLocalComputerMultimodalStatus(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("offline status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if upstreamHits.Load() != hitsBeforeOffline {
		t.Fatalf("offline computer should not call upstream")
	}

	// 4. Non-owner tenant member is forbidden (403).
	bobSession := localAiTestSessionFor("account_bob", "actor_bob", "tenant_space")
	c, rec = localAiTestContextWithSession(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_online/local-models/multimodal-status", nil, params, bobSession)
	application.getLocalComputerMultimodalStatus(c)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-owner status=%d want 403 (body=%s)", rec.Code, rec.Body.String())
	}
}

func TestActOnLocalComputerMultimodalAndManagedProjection(t *testing.T) {
	var lastAction string
	var lastPayload map[string]any
	var returnConflict atomic.Bool

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req map[string]any
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Errorf("decode request: %v", err)
		}
		lastAction, _ = req["action"].(string)
		lastPayload, _ = req["payload"].(map[string]any)

		if returnConflict.Load() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    "EXTERNAL_ENGINE_UNMANAGED",
					"message": "oMLX is installed externally.",
				},
			})
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{
				"accepted": true,
				"status": map[string]any{
					"available":            true,
					"installed":            false,
					"running":              false,
					"attached":             false,
					"management_available": true,
					"platform_supported":   true,
					"managed_engines": []map[string]any{
						{
							"id":                       "mflux",
							"name":                     "mflux",
							"modality":                 "image",
							"state":                    "installing",
							"origin":                   "none",
							"installed":                false,
							"running":                  false,
							"can_install":              false,
							"can_uninstall":            false,
							"supports_service_control": false,
							"job": map[string]any{
								"id":      "eng-1",
								"action":  "install",
								"status":  "running",
								"phase":   "install",
								"message": "Installing mflux via uv",
							},
						},
					},
					"managed_models": []map[string]any{
						{
							"id":                       "flux2-klein-4b",
							"name":                     "FLUX.2 Klein 4B",
							"engine":                   "mflux",
							"modality":                 "image",
							"role":                     "image_generation",
							"license":                  "Apache-2.0",
							"quantization":             "4-bit MLX",
							"repo_id":                  "mflux-community/flux2-klein-4b-mflux-q4",
							"estimated_disk_bytes":     4617089843,
							"estimated_peak_bytes":     11274289152,
							"disk_bytes":               0,
							"state":                    "absent",
							"origin":                   "none",
							"installed":                false,
							"can_download":             true,
							"can_remove":               false,
							"resident":                 false,
							"supports_edit":            true,
							"requires_exclusive_lease": false,
						},
					},
				},
			},
		})
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_online": {
			ComputerID: "comp_online",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_offline": {
			ComputerID: "comp_offline",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_online"}}

	// 1. Valid engine install dispatches local_media_manage and projects managed engines/models.
	c, rec := localAiTestContext(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_online/local-models/multimodal-actions",
		map[string]any{"target_type": "engine", "target_id": "mflux", "action": "install"},
		params,
	)
	application.actOnLocalComputerMultimodal(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("install status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if lastAction != "local_media_manage" || lastPayload["target_id"] != "mflux" {
		t.Fatalf("unexpected upstream dispatch action=%q payload=%+v", lastAction, lastPayload)
	}
	var resp httpapi.LocalMultimodalActionResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if !resp.Accepted || resp.Status.ManagementAvailable == nil || !*resp.Status.ManagementAvailable {
		t.Fatalf("expected accepted=true management_available=true, got %+v", resp)
	}
	if resp.Status.Engines == nil || len(*resp.Status.Engines) != 1 || (*resp.Status.Engines)[0].State != httpapi.LocalMultimodalEngineViewStateInstalling {
		t.Fatalf("unexpected projected engines: %+v", resp.Status.Engines)
	}
	if resp.Status.Models == nil || len(*resp.Status.Models) != 1 || (*resp.Status.Models)[0].Id != "flux2-klein-4b" {
		t.Fatalf("unexpected projected models: %+v", resp.Status.Models)
	}

	// 2. Invalid target or action returns 400 without calling upstream.
	c, rec = localAiTestContext(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_online/local-models/multimodal-actions",
		map[string]any{"target_type": "model", "target_id": "wan2.1-14b", "action": "download"},
		params,
	)
	application.actOnLocalComputerMultimodal(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid target status=%d want 400 (body=%s)", rec.Code, rec.Body.String())
	}

	// 3. Upstream conflict maps cleanly to 409.
	returnConflict.Store(true)
	c, rec = localAiTestContext(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_online/local-models/multimodal-actions",
		map[string]any{"target_type": "engine", "target_id": "omlx", "action": "uninstall"},
		params,
	)
	application.actOnLocalComputerMultimodal(c)
	if rec.Code != http.StatusConflict {
		t.Fatalf("conflict status=%d want 409 (body=%s)", rec.Code, rec.Body.String())
	}
	returnConflict.Store(false)

	// 4. Offline computer returns 503.
	offlineParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_offline"}}
	c, rec = localAiTestContext(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_offline/local-models/multimodal-actions",
		map[string]any{"target_type": "engine", "target_id": "mflux", "action": "install"},
		offlineParams,
	)
	application.actOnLocalComputerMultimodal(c)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("offline status=%d want 503 (body=%s)", rec.Code, rec.Body.String())
	}

	// 5. Non-owner is forbidden (403).
	bobSession := localAiTestSessionFor("account_bob", "actor_bob", "tenant_space")
	c, rec = localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/tenant_space/local-computers/comp_online/local-models/multimodal-actions",
		map[string]any{"target_type": "engine", "target_id": "mflux", "action": "install"},
		params,
		bobSession,
	)
	application.actOnLocalComputerMultimodal(c)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-owner status=%d want 403 (body=%s)", rec.Code, rec.Body.String())
	}
}

func TestGetPrivacyRouterOverviewForwardsRecentEventsAndReconcilesDrift(t *testing.T) {
	var (
		mu             sync.Mutex
		actions        []string
		daemonPolicy   = map[string]any{"mode": "standard", "block_categories": []string{"PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"}, "max_high_risk_before_block": 0, "local_classifier_enabled": false}
		daemonGlossary = []map[string]any{}
	)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.HasPrefix(r.URL.Path, "/internal/v1/hybrid-router/overview") {
			_ = json.NewEncoder(w).Encode(map[string]any{})
			return
		}
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		actions = append(actions, body.Action)
		switch body.Action {
		case "update_policy":
			daemonPolicy = body.Payload
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"result": body.Payload})
		case "update_glossary":
			if entries, ok := body.Payload["entries"].([]any); ok {
				next := make([]map[string]any, 0, len(entries))
				for _, item := range entries {
					if m, ok := item.(map[string]any); ok {
						next = append(next, m)
					}
				}
				daemonGlossary = next
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"result": body.Payload})
		case "airlock_status":
			pol := daemonPolicy
			gl := daemonGlossary
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"policy":   pol,
					"glossary": gl,
					"session_audit": map[string]any{
						"session_id":          "sess-live",
						"total_requests":      2,
						"pseudonymized_count": 1,
						"blocked_count":       0,
						"allowed_count":       1,
						"total_masked":        3,
						"total_rehydrated":    2,
						"entity_counts":       map[string]int{"API_KEY": 2, "INTERNAL_IP": 1},
					},
					"pending_decisions": []map[string]any{
						{
							"decision_id":   "dec-1",
							"session_id":    "sess-live",
							"endpoint":      "/v1/messages",
							"reason":        "blocked_category:PRIVATE_KEY",
							"entity_counts": map[string]int{"PRIVATE_KEY": 1},
							"choices":       []string{"pseudonymize_and_send", "fallback_local", "abort"},
							"in_flight":     true,
							"created_at":    "2026-12-09T12:00:00Z",
						},
					},
					"recent_events": []map[string]any{
						{
							"id":               "airlock-ev-1",
							"timestamp":        "2026-12-09T12:00:00Z",
							"action":           "pseudonymize",
							"endpoint":         "/v1/messages",
							"total_masked":     3,
							"rehydrated_count": 2,
							"entity_counts":    map[string]int{"API_KEY": 2, "INTERNAL_IP": 1},
						},
					},
				},
			})
		default:
			mu.Unlock()
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	now := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_drift": {
			ComputerID: "comp_drift",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	// Persist a stricter policy and glossary in TeamHub directly (simulating offline edits or daemon restart drift).
	cfg, err := application.localAiLabService().GetPrivacyRouterConfig(t.Context(), "tenant_space", "comp_drift")
	if err != nil {
		t.Fatalf("GetPrivacyRouterConfig: %v", err)
	}
	if cfg.Policy.LocalClassifierEnabled {
		t.Fatal("expected default LocalClassifierEnabled=false to match Daemon 24 GB guard")
	}
	cfg.Policy.Mode = "strict"
	cfg.Glossary = []localailab.GlossaryEntry{{Term: "Project Zephyr", Category: "COMPANY", WholeWord: true}}
	if _, err := application.localAiLabService().SavePrivacyRouterConfig(t.Context(), cfg); err != nil {
		t.Fatalf("SavePrivacyRouterConfig: %v", err)
	}

	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_drift"}}
	c, rec := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_drift/privacy-router", nil, params)
	application.getPrivacyRouterOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("overview status=%d body=%s", rec.Code, rec.Body.String())
	}

	var decoded struct {
		PendingDecisions []struct {
			DecisionID string `json:"decision_id"`
			InFlight   bool   `json:"in_flight"`
		} `json:"pending_decisions"`
		RecentEvents []struct {
			ID              string         `json:"id"`
			TotalMasked     int            `json:"total_masked"`
			RehydratedCount int            `json:"rehydrated_count"`
			EntityCounts    map[string]int `json:"entity_counts"`
		} `json:"recent_events"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("unmarshal overview: %v", err)
	}
	if len(decoded.PendingDecisions) != 1 || !decoded.PendingDecisions[0].InFlight {
		t.Fatalf("expected in_flight pending decision forwarded, got %+v", decoded.PendingDecisions)
	}
	if len(decoded.RecentEvents) != 1 || decoded.RecentEvents[0].ID != "airlock-ev-1" || decoded.RecentEvents[0].TotalMasked != 3 || decoded.RecentEvents[0].RehydratedCount != 2 {
		t.Fatalf("expected recent_events forwarded, got %+v", decoded.RecentEvents)
	}

	mu.Lock()
	firstRunActions := append([]string(nil), actions...)
	actions = nil
	mu.Unlock()
	if !slices.Contains(firstRunActions, "update_policy") || !slices.Contains(firstRunActions, "update_glossary") {
		t.Fatalf("expected drifted Daemon to receive update_policy and update_glossary, got %v", firstRunActions)
	}

	// Second overview call after Daemon reconciled must perform zero extra writes.
	c, rec = localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_drift/privacy-router", nil, params)
	application.getPrivacyRouterOverview(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("second overview status=%d body=%s", rec.Code, rec.Body.String())
	}
	mu.Lock()
	secondRunActions := append([]string(nil), actions...)
	mu.Unlock()
	if len(secondRunActions) != 1 || secondRunActions[0] != "airlock_status" {
		t.Fatalf("expected aligned Daemon to skip redundant writes, got %v", secondRunActions)
	}
}

func TestPrivacyRouterClassifierEngineAndCompareHandler(t *testing.T) {
	var seenAction string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		seenAction = body.Action
		w.Header().Set("Content-Type", "application/json")
		switch body.Action {
		case "privacy_compare":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": "privacy_compare",
				"result": map[string]any{
					"input_chars": 24,
					"tracks": map[string]any{
						"l1_only": map[string]any{
							"engine":        "l1_only",
							"available":     true,
							"degraded":      false,
							"latency_ms":    0.4,
							"finding_count": 1,
							"entity_counts": map[string]int{"PHONE": 1},
							"spans":         []any{},
							"masked_text":   "Call {{PHONE_1}}",
						},
					},
					"diff": map[string]any{
						"agreed_count":             1,
						"only_hot_llm_count":       0,
						"only_dedicated_ner_count": 1,
						"l1_baseline_count":        1,
					},
					"classifier_status": map[string]any{
						"active_engine":     "dedicated_ner",
						"hot_llm_available": false,
						"ner_available":     true,
						"ner_model":         "gliner-multi-pii-v1",
					},
				},
			})
		default:
			_ = json.NewEncoder(w).Encode(map[string]any{
				"action": body.Action,
				"result": map[string]any{"ok": true},
			})
		}
	}))
	defer upstream.Close()

	now := time.Now()
	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_cmp": {
			ComputerID: "comp_cmp",
			Status:     "online",
			LastSeenAt: &now,
			Owner: agentruntimestate.LocalComputerOwner{
				TenantID:     "tenant_space",
				OwnerActorID: "actor_alice",
			},
		},
	}, "account_alice")
	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_cmp"}}

	// 1. Update classifier_engine to hot_llm and verify sync; legacy dedicated_ner normalizes to hot_llm.
	c, rec := localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_cmp/privacy-router/policy", map[string]any{
		"classifier_engine": "dedicated_ner",
	}, params)
	application.updatePrivacyRouterPolicy(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("update policy status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"classifier_engine":"hot_llm"`)) || !bytes.Contains(rec.Body.Bytes(), []byte(`"local_classifier_enabled":true`)) {
		t.Fatalf("unexpected policy body: %s", rec.Body.String())
	}

	// 2. Reject invalid classifier_engine and retired ner_endpoint field.
	c, rec = localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_cmp/privacy-router/policy", map[string]any{
		"classifier_engine": "external_cloud",
	}, params)
	application.updatePrivacyRouterPolicy(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid engine status=%d want 400", rec.Code)
	}
	c, rec = localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_cmp/privacy-router/policy", map[string]any{
		"ner_endpoint": "http://127.0.0.1:18421",
	}, params)
	application.updatePrivacyRouterPolicy(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("retired ner_endpoint status=%d want 400", rec.Code)
	}

	// 3. Reject empty compare input.
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_cmp/privacy-router/compare", map[string]any{
		"text": "   ",
	}, params)
	application.comparePrivacyRouterClassifiers(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty compare text status=%d want 400", rec.Code)
	}

	// 4. Live compare forwards privacy_compare action and sets Cache-Control: no-store.
	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_cmp/privacy-router/compare", map[string]any{
		"text": "Call 13800138000 for help",
	}, params)
	application.comparePrivacyRouterClassifiers(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("compare status=%d body=%s", rec.Code, rec.Body.String())
	}
	if seenAction != "privacy_compare" {
		t.Fatalf("dispatched action = %q, want privacy_compare", seenAction)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}
	if !bytes.Contains(rec.Body.Bytes(), []byte(`"gliner-multi-pii-v1"`)) {
		t.Fatalf("unexpected compare response: %s", rec.Body.String())
	}
}

func TestPrivacyRouterPolicyAndGlossaryPropagateDaemonSyncErrors(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadGateway)
		_, _ = w.Write([]byte(`{"error":"daemon_sync_failed"}`))
	}))
	defer upstream.Close()

	now := time.Now().UTC()
	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_online": {
			ComputerID: "comp_online",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")
	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_online"}}

	c, rec := localAiTestContext(http.MethodPatch, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/policy", map[string]any{
		"mode":              "strict",
		"classifier_engine": "hot_llm",
	}, params)
	application.updatePrivacyRouterPolicy(c)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "PRIVACY_DAEMON_SYNC_FAILED") {
		t.Fatalf("policy sync failure status=%d body=%s want 503 PRIVACY_DAEMON_SYNC_FAILED", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/glossary", map[string]any{
		"entries": []map[string]any{{"term": "Project Orion", "category": "PROJECT_CODENAME"}},
	}, params)
	application.updatePrivacyRouterGlossary(c)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "PRIVACY_DAEMON_SYNC_FAILED") {
		t.Fatalf("glossary sync failure status=%d body=%s want 503 PRIVACY_DAEMON_SYNC_FAILED", rec.Code, rec.Body.String())
	}
}

func TestLocalArenaDebateStreamFlushesSSEIncrementallyAndCancelsUpstream(t *testing.T) {
	releaseSecond := make(chan struct{})
	upstreamCanceled := make(chan struct{}, 1)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/internal/v1/local-arena/debates/stream" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer internal-secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		flusher, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "flusher unavailable", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("event: juror_chunk\ndata: {\"round\":1,\"text\":\"frame-1\"}\n\n"))
		flusher.Flush()

		select {
		case <-releaseSecond:
			_, _ = w.Write([]byte("event: verdict\ndata: {\"done\":true}\n\n"))
			flusher.Flush()
		case <-r.Context().Done():
			select {
			case upstreamCanceled <- struct{}{}:
			default:
			}
		}
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	stubLocalAiLabAccess(t, nil, "account_alice")

	// Verify POST /v0/local-arena/debates/stream is mounted on app.routes().
	fullEngine := application.routes()
	var mounted bool
	for _, info := range fullEngine.Routes() {
		if info.Method == http.MethodPost && info.Path == "/v0/local-arena/debates/stream" {
			mounted = true
			break
		}
	}
	if !mounted {
		t.Fatal("POST /v0/local-arena/debates/stream is not mounted on app.routes()")
	}

	// Build an isolated test server invoking proxyLocalArenaStreamRoute with authenticated host owner session.
	router := gin.New()
	router.POST("/v0/local-arena/debates/stream", func(c *gin.Context) {
		c.Set("request_id", "sse-stream-test")
		c.Set(principalKey, principal{Session: spaceTestSession()})
		application.proxyLocalArenaStreamRoute(c)
	})
	proxyServer := httptest.NewServer(router)
	defer proxyServer.Close()

	// 1. Live incremental SSE delivery: frame 1 arrives BEFORE releaseSecond is closed.
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, proxyServer.URL+"/v0/local-arena/debates/stream", strings.NewReader(`{"topic":"Test"}`))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := proxyServer.Client().Do(req)
	if err != nil {
		t.Fatalf("stream request failed: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stream status=%d want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("Content-Type=%q want text/event-stream", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control=%q want no-store", cc)
	}
	if bufHdr := resp.Header.Get("X-Accel-Buffering"); bufHdr != "no" {
		t.Fatalf("X-Accel-Buffering=%q want no", bufHdr)
	}

	reader := bufio.NewReader(resp.Body)
	firstDone := make(chan string, 1)
	go func() {
		l1, _ := reader.ReadString('\n')
		l2, _ := reader.ReadString('\n')
		l3, _ := reader.ReadString('\n')
		firstDone <- l1 + l2 + l3
	}()

	select {
	case frame1 := <-firstDone:
		if !strings.Contains(frame1, "event: juror_chunk") || !strings.Contains(frame1, "frame-1") {
			t.Fatalf("unexpected first SSE frame: %q", frame1)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first SSE frame to flush incrementally")
	}

	// Release second frame and confirm it arrives cleanly.
	close(releaseSecond)
	rest, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("read remaining SSE stream: %v", err)
	}
	if !strings.Contains(string(rest), "event: verdict") || !strings.Contains(string(rest), `"done":true`) {
		t.Fatalf("unexpected second SSE frame: %q", string(rest))
	}

	// 2. Client disconnect mid-stream cancels upstream Node Services promptly.
	releaseSecond = make(chan struct{})
	cancelCtx, cancelClient := context.WithCancel(t.Context())
	req2, err := http.NewRequestWithContext(cancelCtx, http.MethodPost, proxyServer.URL+"/v0/local-arena/debates/stream", strings.NewReader(`{"topic":"Abort"}`))
	if err != nil {
		t.Fatalf("new abort request: %v", err)
	}
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := proxyServer.Client().Do(req2)
	if err != nil {
		t.Fatalf("abort stream request failed: %v", err)
	}
	r2 := bufio.NewReader(resp2.Body)
	if _, err := r2.ReadString('\n'); err != nil {
		t.Fatalf("read first line before abort: %v", err)
	}
	cancelClient()
	_ = resp2.Body.Close()

	select {
	case <-upstreamCanceled:
	case <-time.After(3 * time.Second):
		t.Fatal("upstream SSE handler was not canceled when client disconnected")
	}
}

func TestPrivacyRouterPurgeVaultAndSubmitDecisionErrorPropagation(t *testing.T) {
	var (
		mu          sync.Mutex
		lastAction  string
		lastPayload map[string]any
		upstreamHit atomic.Int32
		failNext    atomic.Bool
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHit.Add(1)
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		lastAction = body.Action
		lastPayload = body.Payload
		mu.Unlock()
		if failNext.Load() {
			w.WriteHeader(http.StatusBadGateway)
			_, _ = w.Write([]byte(`{"error":"daemon_control_failed"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if body.Action == "submit_decision" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"decision_id":         body.Payload["decision_id"],
					"choice":              body.Payload["choice"],
					"resolved":            true,
					"in_flight":           false,
					"resumed_in_flight":   false,
					"origin_verified":     false,
					"auto_resume_allowed": false,
					"auto_resume_reason":  "denied_or_aborted",
				},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{"ok": true},
		})
	}))
	defer upstream.Close()

	now := time.Now().UTC()
	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_online": {
			ComputerID: "comp_online",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_offline": {
			ComputerID: "comp_offline",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	onlinePurgeParams := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_online"},
		{Key: "sessionId", Value: "sess-1"},
	}
	offlinePurgeParams := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_offline"},
		{Key: "sessionId", Value: "sess-1"},
	}
	onlineDecisionParams := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_online"},
		{Key: "decisionId", Value: "dec-1"},
	}
	offlineDecisionParams := gin.Params{
		{Key: "tenantId", Value: "tenant_space"},
		{Key: "computerId", Value: "comp_offline"},
		{Key: "decisionId", Value: "dec-1"},
	}

	// 1. Offline computers must fail with 503 LOCAL_COMPUTER_OFFLINE and never return fake 204.
	c, rec := localAiTestContext(http.MethodDelete, "/v0/tenants/tenant_space/local-computers/comp_offline/privacy-router/sessions/sess-1/vault", nil, offlinePurgeParams)
	application.purgePrivacyRouterSessionVault(c)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "LOCAL_COMPUTER_OFFLINE") {
		t.Fatalf("offline purge status=%d body=%s want 503 LOCAL_COMPUTER_OFFLINE", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_offline/privacy-router/decisions/dec-1", map[string]any{"choice": "pseudonymize_and_send"}, offlineDecisionParams)
	application.submitPrivacyRouterDecision(c)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "LOCAL_COMPUTER_OFFLINE") {
		t.Fatalf("offline decision status=%d body=%s want 503 LOCAL_COMPUTER_OFFLINE", rec.Code, rec.Body.String())
	}
	if hits := upstreamHit.Load(); hits != 0 {
		t.Fatalf("offline requests reached upstream %d times, want 0", hits)
	}

	// 2. Online computer with successful daemon dispatch returns 204.
	c, rec = localAiTestContext(http.MethodDelete, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/sessions/sess-1/vault", nil, onlinePurgeParams)
	application.purgePrivacyRouterSessionVault(c)
	c.Writer.WriteHeaderNow()
	if rec.Code != http.StatusNoContent {
		t.Fatalf("online purge status=%d body=%s want 204", rec.Code, rec.Body.String())
	}
	mu.Lock()
	if lastAction != "purge_vault" || lastPayload["session_id"] != "sess-1" {
		mu.Unlock()
		t.Fatalf("unexpected purge dispatch action=%q payload=%+v", lastAction, lastPayload)
	}
	mu.Unlock()

	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-1", map[string]any{"choice": "  fallback_local  "}, onlineDecisionParams)
	application.submitPrivacyRouterDecision(c)
	c.Writer.WriteHeaderNow()
	if rec.Code != http.StatusOK {
		t.Fatalf("online decision status=%d body=%s want 200", rec.Code, rec.Body.String())
	}
	var decisionReceipt map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &decisionReceipt); err != nil {
		t.Fatalf("decode decision receipt: %v", err)
	}
	if decisionReceipt["decision_id"] != "dec-1" || decisionReceipt["choice"] != "fallback_local" || decisionReceipt["auto_resume_allowed"] != false || decisionReceipt["auto_resume_reason"] != "denied_or_aborted" {
		t.Fatalf("unexpected decision receipt: %+v", decisionReceipt)
	}
	mu.Lock()
	if lastAction != "submit_decision" || lastPayload["decision_id"] != "dec-1" || lastPayload["choice"] != "fallback_local" {
		mu.Unlock()
		t.Fatalf("unexpected decision dispatch action=%q payload=%+v", lastAction, lastPayload)
	}
	mu.Unlock()

	// 3. Online computer with daemon dispatch failure must propagate 503 error instead of fake 204.
	failNext.Store(true)
	c, rec = localAiTestContext(http.MethodDelete, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/sessions/sess-1/vault", nil, onlinePurgeParams)
	application.purgePrivacyRouterSessionVault(c)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "PRIVACY_VAULT_PURGE_FAILED") {
		t.Fatalf("failed purge status=%d body=%s want 503 PRIVACY_VAULT_PURGE_FAILED", rec.Code, rec.Body.String())
	}

	c, rec = localAiTestContext(http.MethodPost, "/v0/tenants/tenant_space/local-computers/comp_online/privacy-router/decisions/dec-1", map[string]any{"choice": "abort"}, onlineDecisionParams)
	application.submitPrivacyRouterDecision(c)
	if rec.Code != http.StatusServiceUnavailable || !strings.Contains(rec.Body.String(), "PRIVACY_DECISION_SUBMIT_FAILED") {
		t.Fatalf("failed decision status=%d body=%s want 503 PRIVACY_DECISION_SUBMIT_FAILED", rec.Code, rec.Body.String())
	}
}

func TestVoiceCompanionMeetingCoachResetRouteAuthAndProxy(t *testing.T) {
	var (
		upstreamHits atomic.Int32
		lastMethod   string
		lastURI      string
		lastAuth     string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		lastMethod = r.Method
		lastURI = r.URL.RequestURI()
		lastAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"cards":[],"windowChunkCount":0,"quietMode":false}`))
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "internal-secret")
	stubLocalAiLabAccess(t, nil, "account_alice")

	// 1. Verify full routes() engine mounts POST /v1/voice-companion/meeting-coach/reset.
	fullEngine := application.routes()
	var mounted bool
	for _, info := range fullEngine.Routes() {
		if info.Method == http.MethodPost && info.Path == "/v1/voice-companion/meeting-coach/reset" {
			mounted = true
			break
		}
	}
	if !mounted {
		t.Fatal("POST /v1/voice-companion/meeting-coach/reset is not mounted on app.routes()")
	}

	// 2. Unauthenticated request on mounted route must be rejected with 401.
	unauthRec := httptest.NewRecorder()
	unauthReq := httptest.NewRequest(http.MethodPost, "/v1/voice-companion/meeting-coach/reset", nil)
	fullEngine.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated reset status=%d want 401 (body=%s)", unauthRec.Code, unauthRec.Body.String())
	}

	// 3. Authenticated non-host-owner is forbidden (403) and never reaches upstream.
	bobSession := localAiTestSessionFor("account_bob", "actor_bob", "tenant_space")
	c, rec := localAiTestContextWithSession(http.MethodPost, "/v1/voice-companion/meeting-coach/reset", nil, nil, bobSession)
	application.proxyVoiceCompanionRoute(c)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-host reset status=%d want 403 (body=%s)", rec.Code, rec.Body.String())
	}
	if hits := upstreamHits.Load(); hits != 0 {
		t.Fatalf("non-host reset reached upstream %d times, want 0", hits)
	}

	// 4. Authenticated host-owner forwards POST /v1/voice-companion/meeting-coach/reset cleanly.
	c, rec = localAiTestContext(http.MethodPost, "/v1/voice-companion/meeting-coach/reset", nil, nil)
	application.proxyVoiceCompanionRoute(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("host reset status=%d want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if lastMethod != http.MethodPost || lastURI != "/v1/voice-companion/meeting-coach/reset" {
		t.Fatalf("upstream got %s %s want POST /v1/voice-companion/meeting-coach/reset", lastMethod, lastURI)
	}
	if lastAuth != "Bearer internal-secret" {
		t.Fatalf("upstream auth=%q want Bearer internal-secret", lastAuth)
	}
	if !strings.Contains(rec.Body.String(), `"windowChunkCount":0`) {
		t.Fatalf("unexpected reset response body: %s", rec.Body.String())
	}
}

func TestLocalSkillScanModelSerializesEmptySlicesAsJSONArrays(t *testing.T) {
	nativeSrc := "~/.claude/skills/clean"
	nativeEnabled := true
	model := localSkillScanModel(roomagent.LocalSkillScan{
		ScanID:      "scan-1",
		ComputerID:  "comp-1",
		RuntimeType: "claude",
		ExpiresAt:   time.Now().UTC(),
		Items: []roomagent.LocalSkillCandidate{
			{
				NativeSource:  &nativeSrc,
				NativeEnabled: &nativeEnabled,
				CandidateRef:  "cand-1",
				Name:          "clean",
				Description:   "Clean skill",
				PackageSHA256: "abc",
				FileCount:     1,
				SizeBytes:     64,
				Importability: "ready",
			},
		},
	})
	raw, err := json.Marshal(model)
	if err != nil {
		t.Fatalf("marshal localSkillScanModel: %v", err)
	}
	body := string(raw)
	if !strings.Contains(body, `"risk_flags":[]`) {
		t.Fatalf("expected risk_flags as empty JSON array, got %s", body)
	}
	if !strings.Contains(body, `"normalizations":[]`) {
		t.Fatalf("expected normalizations as empty JSON array, got %s", body)
	}
}

func TestSetSavingsReferenceModelRejectsUpstreamBadRequestWithoutPersisting(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/internal/v1/hybrid-router/savings/reference-model" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"unknown model"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer upstream.Close()

	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_1": {
			ComputerID: "comp_1",
			Status:     "online",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	prParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_1"}}
	c, rec := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_1/privacy-router/savings/reference-model", map[string]any{
		"model_id": "invalid-model-xyz",
	}, prParams)
	application.setSavingsReferenceModel(c)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for upstream invalid reference model, got %d body=%s", rec.Code, rec.Body.String())
	}

	cfg, err := application.localAiLabService().GetPrivacyRouterConfig(context.Background(), "tenant_space", "comp_1")
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if cfg.ReferenceModelID == "invalid-model-xyz" {
		t.Fatalf("invalid reference model must not be persisted in DB")
	}
}

func TestApplyPrivacyPolicyUpdateSyncsClassifierEngineWithLocalClassifierEnabled(t *testing.T) {
	application := newLocalAiLabTestApp("", "")
	computer := agentruntimestate.LocalComputer{
		ComputerID: "comp_sync",
		Status:     "offline",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
	}

	saved, err := application.applyPrivacyPolicyUpdate(context.Background(), computer, localailab.PrivacyPolicyState{
		Mode:                   "standard",
		BlockCategories:        []string{"PRIVATE_KEY"},
		MaxHighRiskBeforeBlock: 1,
		LocalClassifierEnabled: true,
		ClassifierEngine:       "hot_llm",
	})
	if err != nil {
		t.Fatalf("enable local classifier: %v", err)
	}
	if !saved.LocalClassifierEnabled || saved.ClassifierEngine != "hot_llm" {
		t.Fatalf("expected local_classifier_enabled=true & classifier_engine=hot_llm, got %+v", saved)
	}

	// Simulate downgrade replay leaving ClassifierEngine empty while LocalClassifierEnabled=false.
	saved2, err := application.applyPrivacyPolicyUpdate(context.Background(), computer, localailab.PrivacyPolicyState{
		Mode:                   "standard",
		BlockCategories:        []string{"PRIVATE_KEY"},
		MaxHighRiskBeforeBlock: 1,
		LocalClassifierEnabled: false,
	})
	if err != nil {
		t.Fatalf("disable local classifier: %v", err)
	}
	if saved2.LocalClassifierEnabled || saved2.ClassifierEngine != "l1_only" {
		t.Fatalf("expected local_classifier_enabled=false & classifier_engine=l1_only, got %+v", saved2)
	}
}

func TestLocalComputerHardwareAccelGetSetAndVoiceSync(t *testing.T) {
	var (
		mu             sync.Mutex
		lastAction     string
		lastPayload    map[string]any
		daemonEnabled  = true
		syncedVoiceGPU = true
		voiceSyncCalls int
	)

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		action, _ := body["action"].(string)
		payload, _ := body["payload"].(map[string]any)

		mu.Lock()
		lastAction = action
		lastPayload = payload
		if action == "hardware_accel_set" {
			if enabled, ok := payload["enabled"].(bool); ok {
				daemonEnabled = enabled
			}
		}
		cur := daemonEnabled
		mu.Unlock()

		effective := "cpu"
		if cur {
			effective = "metal"
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"action": action,
			"result": map[string]any{
				"enabled":             cur,
				"detected_backend":    "metal",
				"effective_backend":   effective,
				"available_providers": []string{"metal", "coreml", "cpu"},
				"device_label":        "Apple Silicon · Metal / CoreML",
				"updated_at":          "2026-12-21T09:45:00Z",
			},
		})
	}))
	defer upstream.Close()

	prevRead := readHardwareAccelVoiceUseGPU
	prevSync := syncHardwareAccelVoiceUseGPU
	readHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string) (bool, bool) {
		mu.Lock()
		defer mu.Unlock()
		return syncedVoiceGPU, true
	}
	syncHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string, enabled bool) bool {
		mu.Lock()
		defer mu.Unlock()
		syncedVoiceGPU = enabled
		voiceSyncCalls++
		return true
	}
	t.Cleanup(func() {
		readHardwareAccelVoiceUseGPU = prevRead
		syncHardwareAccelVoiceUseGPU = prevSync
	})

	now := time.Now().UTC()
	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_hw": {
			ComputerID: "comp_hw",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_offline": {
			ComputerID: "comp_offline",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_hw"}}

	// 1. Non-owner is forbidden.
	otherSession := localAiTestSessionFor("account_bob", "actor_bob", "tenant_space")
	cForbidden, recForbidden := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/tenant_space/local-computers/comp_hw/local-models/hardware-accel",
		nil,
		params,
		otherSession,
	)
	application.getLocalComputerHardwareAccel(cForbidden)
	if recForbidden.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-owner, got %d body=%s", recForbidden.Code, recForbidden.Body.String())
	}

	// 2. Owner GET reads live hardware acceleration status from daemon.
	cGet, recGet := localAiTestContext(
		http.MethodGet,
		"/v0/tenants/tenant_space/local-computers/comp_hw/local-models/hardware-accel",
		nil,
		params,
	)
	application.getLocalComputerHardwareAccel(cGet)
	if recGet.Code != http.StatusOK {
		t.Fatalf("GET hardware-accel status=%d body=%s", recGet.Code, recGet.Body.String())
	}
	var gotView httpapi.LocalHardwareAccelView
	if err := json.Unmarshal(recGet.Body.Bytes(), &gotView); err != nil {
		t.Fatalf("decode GET view: %v", err)
	}
	if !gotView.Online || !gotView.Enabled || gotView.DetectedBackend != httpapi.LocalHardwareAccelBackendMetal || gotView.EffectiveBackend != httpapi.LocalHardwareAccelEffectiveMetal {
		t.Fatalf("unexpected GET view: %+v", gotView)
	}
	mu.Lock()
	if lastAction != "hardware_accel_get" {
		mu.Unlock()
		t.Fatalf("lastAction=%q want hardware_accel_get", lastAction)
	}
	mu.Unlock()

	// 3. Owner PUT disables hardware acceleration, updates daemon, and syncs VoiceSettings.use_gpu.
	cPut, recPut := localAiTestContext(
		http.MethodPut,
		"/v0/tenants/tenant_space/local-computers/comp_hw/local-models/hardware-accel",
		map[string]any{"enabled": false},
		params,
	)
	application.setLocalComputerHardwareAccel(cPut)
	if recPut.Code != http.StatusOK {
		t.Fatalf("PUT hardware-accel status=%d body=%s", recPut.Code, recPut.Body.String())
	}
	var putView httpapi.LocalHardwareAccelView
	if err := json.Unmarshal(recPut.Body.Bytes(), &putView); err != nil {
		t.Fatalf("decode PUT view: %v", err)
	}
	if putView.Enabled || putView.EffectiveBackend != httpapi.LocalHardwareAccelEffectiveCpu || putView.VoiceUseGpuSynced == nil || !*putView.VoiceUseGpuSynced {
		t.Fatalf("unexpected PUT view: %+v", putView)
	}
	mu.Lock()
	if lastAction != "hardware_accel_set" || lastPayload["enabled"] != false || syncedVoiceGPU || voiceSyncCalls != 1 {
		t.Fatalf("expected daemon + voice sync false: action=%q payload=%v voiceGPU=%v calls=%d", lastAction, lastPayload, syncedVoiceGPU, voiceSyncCalls)
	}
	mu.Unlock()

	// 4. PUT missing enabled boolean returns 400.
	cBad, recBad := localAiTestContext(
		http.MethodPut,
		"/v0/tenants/tenant_space/local-computers/comp_hw/local-models/hardware-accel",
		map[string]any{},
		params,
	)
	application.setLocalComputerHardwareAccel(cBad)
	if recBad.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for missing enabled field, got %d body=%s", recBad.Code, recBad.Body.String())
	}

	// 5. Offline computer falls back cleanly to persisted voice GPU preference.
	offParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_offline"}}
	cOff, recOff := localAiTestContext(
		http.MethodGet,
		"/v0/tenants/tenant_space/local-computers/comp_offline/local-models/hardware-accel",
		nil,
		offParams,
	)
	application.getLocalComputerHardwareAccel(cOff)
	if recOff.Code != http.StatusOK {
		t.Fatalf("offline GET status=%d body=%s", recOff.Code, recOff.Body.String())
	}
	var offView httpapi.LocalHardwareAccelView
	if err := json.Unmarshal(recOff.Body.Bytes(), &offView); err != nil {
		t.Fatalf("decode offline view: %v", err)
	}
	if offView.Online || offView.Enabled || offView.DetectedBackend != httpapi.LocalHardwareAccelBackendCpu {
		t.Fatalf("unexpected offline fallback view: %+v", offView)
	}
	if offView.DaemonSynced == nil || *offView.DaemonSynced || offView.SyncState == nil || *offView.SyncState != httpapi.LocalHardwareAccelSyncPendingReconnect {
		t.Fatalf("expected offline GET to report daemon_synced=false & pending_reconnect, got %+v", offView)
	}
}

func TestLocalComputerHardwareAccelReconciliationAndNoFake200(t *testing.T) {
	var (
		mu              sync.Mutex
		daemonStatus    = http.StatusOK
		daemonErrCode   = ""
		daemonEnabled   = true
		voiceEnabled    = true
		voiceWriteOK    = true
		voiceWriteCalls = 0
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Action  string         `json:"action"`
			Payload map[string]any `json:"payload"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		st := daemonStatus
		code := daemonErrCode
		if body.Action == "hardware_accel_set" && st == http.StatusOK {
			if v, ok := body.Payload["enabled"].(bool); ok {
				daemonEnabled = v
			}
		}
		cur := daemonEnabled
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		if st != http.StatusOK {
			w.WriteHeader(st)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"code":    code,
					"message": "daemon failed",
				},
			})
			return
		}
		effective := "metal"
		if !cur {
			effective = "cpu"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"result": map[string]any{
				"enabled":             cur,
				"detected_backend":    "metal",
				"effective_backend":   effective,
				"available_providers": []string{"metal", "coreml", "cpu"},
				"device_label":        "Apple Silicon · Metal / CoreML",
				"applies_to":          []string{"voice_asr", "voice_tts", "onnx_extensions"},
				"excluded_engines":    []string{"mflux", "mlx-video"},
			},
		})
	}))
	defer upstream.Close()

	prevRead := readHardwareAccelVoiceUseGPU
	prevSync := syncHardwareAccelVoiceUseGPU
	readHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string) (bool, bool) {
		mu.Lock()
		defer mu.Unlock()
		return voiceEnabled, true
	}
	syncHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string, enabled bool) bool {
		mu.Lock()
		defer mu.Unlock()
		voiceWriteCalls++
		if !voiceWriteOK {
			return false
		}
		voiceEnabled = enabled
		return true
	}
	t.Cleanup(func() {
		readHardwareAccelVoiceUseGPU = prevRead
		syncHardwareAccelVoiceUseGPU = prevSync
	})

	now := time.Now().UTC()
	application := newLocalAiLabTestApp(upstream.URL, "secret-token")
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_on": {
			ComputerID: "comp_on",
			Status:     "online",
			LastSeenAt: &now,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
		"comp_off": {
			ComputerID: "comp_off",
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	onParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_on"}}
	offParams := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_off"}}

	// 1. Daemon 503 must return 503 and NEVER mutate VoiceSettings.use_gpu.
	mu.Lock()
	daemonStatus = http.StatusServiceUnavailable
	daemonErrCode = "SERVICE_UNAVAILABLE"
	voiceWriteCalls = 0
	voiceEnabled = true
	mu.Unlock()

	c503, rec503 := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_on/local-models/hardware-accel", map[string]any{"enabled": false}, onParams)
	application.setLocalComputerHardwareAccel(c503)
	if rec503.Code != http.StatusServiceUnavailable {
		t.Fatalf("daemon 503 status=%d want 503 body=%s", rec503.Code, rec503.Body.String())
	}
	mu.Lock()
	if voiceWriteCalls != 0 || !voiceEnabled {
		mu.Unlock()
		t.Fatalf("VoiceSettings must not be mutated when daemon returns 503: calls=%d enabled=%v", voiceWriteCalls, voiceEnabled)
	}
	mu.Unlock()

	// 2. Offline + VoiceSettings write failure must NEVER return fake 200 (must return 503).
	mu.Lock()
	voiceWriteOK = false
	voiceWriteCalls = 0
	mu.Unlock()
	cDualFail, recDualFail := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_off/local-models/hardware-accel", map[string]any{"enabled": false}, offParams)
	application.setLocalComputerHardwareAccel(cDualFail)
	if recDualFail.Code != http.StatusServiceUnavailable {
		t.Fatalf("offline + voice write failure status=%d want 503 (never fake 200) body=%s", recDualFail.Code, recDualFail.Body.String())
	}

	// 3. Offline + VoiceSettings write succeeds -> 200 with daemon_synced=false, voice_use_gpu_synced=true, sync_state=pending_reconnect.
	mu.Lock()
	voiceWriteOK = true
	mu.Unlock()
	cOffOK, recOffOK := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_off/local-models/hardware-accel", map[string]any{"enabled": false}, offParams)
	application.setLocalComputerHardwareAccel(cOffOK)
	if recOffOK.Code != http.StatusOK {
		t.Fatalf("offline + voice write ok status=%d want 200 body=%s", recOffOK.Code, recOffOK.Body.String())
	}
	var offView httpapi.LocalHardwareAccelView
	if err := json.Unmarshal(recOffOK.Body.Bytes(), &offView); err != nil {
		t.Fatalf("decode offView: %v", err)
	}
	if offView.DaemonSynced == nil || *offView.DaemonSynced || offView.VoiceUseGpuSynced == nil || !*offView.VoiceUseGpuSynced || offView.SyncState == nil || *offView.SyncState != httpapi.LocalHardwareAccelSyncPendingReconnect {
		t.Fatalf("unexpected offline partial sync view: %+v", offView)
	}

	// 4. Online daemon succeeds + VoiceSettings fails -> 200 with daemon_synced=true, voice_use_gpu_synced=false, sync_state=partial.
	mu.Lock()
	daemonStatus = http.StatusOK
	daemonErrCode = ""
	voiceWriteOK = false
	mu.Unlock()
	cPartial, recPartial := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_on/local-models/hardware-accel", map[string]any{"enabled": false}, onParams)
	application.setLocalComputerHardwareAccel(cPartial)
	if recPartial.Code != http.StatusOK {
		t.Fatalf("daemon ok + voice fail status=%d want 200 body=%s", recPartial.Code, recPartial.Body.String())
	}
	var partView httpapi.LocalHardwareAccelView
	if err := json.Unmarshal(recPartial.Body.Bytes(), &partView); err != nil {
		t.Fatalf("decode partView: %v", err)
	}
	if partView.DaemonSynced == nil || !*partView.DaemonSynced || partView.VoiceUseGpuSynced == nil || *partView.VoiceUseGpuSynced || partView.SyncState == nil || *partView.SyncState != httpapi.LocalHardwareAccelSyncPartial {
		t.Fatalf("unexpected daemon-only partial sync view: %+v", partView)
	}

	// 5. GET detects drift when daemon.enabled (false) != voiceSettings.use_gpu (true).
	mu.Lock()
	daemonEnabled = false
	voiceEnabled = true
	mu.Unlock()
	cDrift, recDrift := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_on/local-models/hardware-accel", nil, onParams)
	application.getLocalComputerHardwareAccel(cDrift)
	if recDrift.Code != http.StatusOK {
		t.Fatalf("drift GET status=%d want 200 body=%s", recDrift.Code, recDrift.Body.String())
	}
	var driftView httpapi.LocalHardwareAccelView
	if err := json.Unmarshal(recDrift.Body.Bytes(), &driftView); err != nil {
		t.Fatalf("decode driftView: %v", err)
	}
	if driftView.VoiceUseGpuSynced == nil || *driftView.VoiceUseGpuSynced || driftView.SyncState == nil || *driftView.SyncState != httpapi.LocalHardwareAccelSyncPartial {
		t.Fatalf("expected GET to report drift as partial sync, got %+v", driftView)
	}

	// 6. Voice read+write double failure must NEVER be whitewashed to synced on subsequent GET.
	readHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string) (bool, bool) {
		return true, false
	}
	cVoiceReadFail, recVoiceReadFail := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_on/local-models/hardware-accel", nil, onParams)
	application.getLocalComputerHardwareAccel(cVoiceReadFail)
	if recVoiceReadFail.Code != http.StatusOK {
		t.Fatalf("voice read fail GET status=%d want 200 body=%s", recVoiceReadFail.Code, recVoiceReadFail.Body.String())
	}
	var readFailView httpapi.LocalHardwareAccelView
	if err := json.Unmarshal(recVoiceReadFail.Body.Bytes(), &readFailView); err != nil {
		t.Fatalf("decode readFailView: %v", err)
	}
	if readFailView.VoiceUseGpuSynced == nil || *readFailView.VoiceUseGpuSynced || readFailView.SyncState == nil || *readFailView.SyncState != httpapi.LocalHardwareAccelSyncPartial {
		t.Fatalf("expected GET with unreadable VoiceSettings to stay partial (never synced), got %+v", readFailView)
	}

	// 7. Reconnect auto-reconciliation: offline PUT queues pending_reconnect -> computer comes online -> GET auto-applies hardware_accel_set to daemon and transitions to synced.
	mu.Lock()
	daemonEnabled = true
	voiceEnabled = true
	voiceWriteOK = true
	daemonStatus = http.StatusOK
	mu.Unlock()
	readHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string) (bool, bool) {
		mu.Lock()
		defer mu.Unlock()
		return voiceEnabled, true
	}

	// Step 7a: comp_off is offline; PUT enabled=false persists voice and records pending sync.
	cQueue, recQueue := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_off/local-models/hardware-accel", map[string]any{"enabled": false}, offParams)
	application.setLocalComputerHardwareAccel(cQueue)
	if recQueue.Code != http.StatusOK {
		t.Fatalf("offline queue PUT status=%d body=%s", recQueue.Code, recQueue.Body.String())
	}

	// Step 7b: comp_off comes back online; GET automatically reconciles hardware_accel_set(false) on daemon.
	reconnectedAt := time.Now().UTC()
	stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
		"comp_off": {
			ComputerID: "comp_off",
			Status:     "online",
			LastSeenAt: &reconnectedAt,
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
		},
	}, "account_alice")

	cReconcile, recReconcile := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_off/local-models/hardware-accel", nil, offParams)
	application.getLocalComputerHardwareAccel(cReconcile)
	if recReconcile.Code != http.StatusOK {
		t.Fatalf("reconnect GET status=%d body=%s", recReconcile.Code, recReconcile.Body.String())
	}
	var reconciledView httpapi.LocalHardwareAccelView
	if err := json.Unmarshal(recReconcile.Body.Bytes(), &reconciledView); err != nil {
		t.Fatalf("decode reconciledView: %v", err)
	}
	if reconciledView.Enabled || reconciledView.DaemonSynced == nil || !*reconciledView.DaemonSynced || reconciledView.VoiceUseGpuSynced == nil || !*reconciledView.VoiceUseGpuSynced || reconciledView.SyncState == nil || *reconciledView.SyncState != httpapi.LocalHardwareAccelSyncSynced {
		t.Fatalf("expected reconnect GET to auto-reconcile enabled=false & synced, got %+v", reconciledView)
	}
	mu.Lock()
	reconciledDaemon := daemonEnabled
	mu.Unlock()
	if reconciledDaemon {
		t.Fatal("expected daemon hardware_accel_set(false) to be invoked automatically on reconnect")
	}
}

func TestLocalComputerHardwareAccelConcurrentGetReconcileAndPutSerialized(t *testing.T) {
	for iter := range 5 {
		t.Run(fmt.Sprintf("iter_%d", iter), func(t *testing.T) {
			var (
				mu               sync.Mutex
				daemonEnabled    = true
				voiceEnabled     = true
				blockSetFalse    = false
				blockSetTrue     = false
				setFalseCalls    = 0
				setTrueCalls     = 0
				reconcileEntered chan struct{}
				releaseReconcile chan struct{}
				putEntered       chan struct{}
				releasePut       chan struct{}
			)

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					Action  string         `json:"action"`
					Payload map[string]any `json:"payload"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)

				if body.Action == "hardware_accel_set" {
					val, _ := body.Payload["enabled"].(bool)
					mu.Lock()
					if !val {
						setFalseCalls++
						shouldBlock := blockSetFalse
						entered := reconcileEntered
						release := releaseReconcile
						mu.Unlock()
						if shouldBlock {
							close(entered)
							<-release
						}
					} else {
						setTrueCalls++
						shouldBlock := blockSetTrue
						entered := putEntered
						release := releasePut
						mu.Unlock()
						if shouldBlock {
							close(entered)
							<-release
						}
					}
					mu.Lock()
					daemonEnabled = val
					cur := daemonEnabled
					mu.Unlock()

					effective := "metal"
					if !cur {
						effective = "cpu"
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"result": map[string]any{
							"enabled":             cur,
							"detected_backend":    "metal",
							"effective_backend":   effective,
							"available_providers": []string{"metal", "coreml", "cpu"},
							"device_label":        "Apple Silicon · Metal / CoreML",
						},
					})
					return
				}

				mu.Lock()
				cur := daemonEnabled
				mu.Unlock()
				effective := "metal"
				if !cur {
					effective = "cpu"
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"result": map[string]any{
						"enabled":             cur,
						"detected_backend":    "metal",
						"effective_backend":   effective,
						"available_providers": []string{"metal", "coreml", "cpu"},
						"device_label":        "Apple Silicon · Metal / CoreML",
					},
				})
			}))
			defer upstream.Close()

			prevRead := readHardwareAccelVoiceUseGPU
			prevSync := syncHardwareAccelVoiceUseGPU
			readHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string) (bool, bool) {
				mu.Lock()
				defer mu.Unlock()
				return voiceEnabled, true
			}
			syncHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string, enabled bool) bool {
				mu.Lock()
				defer mu.Unlock()
				voiceEnabled = enabled
				return true
			}
			t.Cleanup(func() {
				readHardwareAccelVoiceUseGPU = prevRead
				syncHardwareAccelVoiceUseGPU = prevSync
			})

			application := newLocalAiLabTestApp(upstream.URL, "secret-token")
			params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_race"}}

			// Sub-scenario A: Offline PUT false -> online GET blocks inside daemon reconcile(false)
			// while concurrent PUT true arrives. Serialization guarantees PUT true executes strictly
			// AFTER reconcile(false) so stale false never overwrites daemon=true.
			stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
				"comp_race": {
					ComputerID: "comp_race",
					Status:     "offline",
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
				},
			}, "account_alice")

			cOffPut, recOffPut := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_race/local-models/hardware-accel", map[string]any{"enabled": false}, params)
			application.setLocalComputerHardwareAccel(cOffPut)
			if recOffPut.Code != http.StatusOK {
				t.Fatalf("offline PUT false status=%d body=%s", recOffPut.Code, recOffPut.Body.String())
			}

			now := time.Now().UTC()
			stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
				"comp_race": {
					ComputerID: "comp_race",
					Status:     "online",
					LastSeenAt: &now,
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
				},
			}, "account_alice")

			mu.Lock()
			blockSetFalse = true
			reconcileEntered = make(chan struct{})
			releaseReconcile = make(chan struct{})
			mu.Unlock()

			var wg sync.WaitGroup
			wg.Add(2)
			var getCode, putCode int
			go func() {
				defer wg.Done()
				cGet, recGet := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_race/local-models/hardware-accel", nil, params)
				application.getLocalComputerHardwareAccel(cGet)
				getCode = recGet.Code
			}()

			<-reconcileEntered
			go func() {
				defer wg.Done()
				cPut, recPut := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_race/local-models/hardware-accel", map[string]any{"enabled": true}, params)
				application.setLocalComputerHardwareAccel(cPut)
				putCode = recPut.Code
			}()

			time.Sleep(40 * time.Millisecond)
			mu.Lock()
			if setTrueCalls != 0 {
				mu.Unlock()
				close(releaseReconcile)
				t.Fatal("PUT true bypassed per-computer serialization while GET reconcile was in flight")
			}
			blockSetFalse = false
			mu.Unlock()
			close(releaseReconcile)
			wg.Wait()

			if getCode != http.StatusOK || putCode != http.StatusOK {
				t.Fatalf("scenario A status codes: get=%d put=%d", getCode, putCode)
			}
			mu.Lock()
			gotDaemon, gotVoice := daemonEnabled, voiceEnabled
			mu.Unlock()
			_, stillPending, _ := application.hardwareAccelPendingSync.Get("tenant_space", "comp_race")
			if !gotDaemon || !gotVoice || stillPending {
				t.Fatalf("scenario A drift: daemon=%v voice=%v pending=%v (want true, true, false)", gotDaemon, gotVoice, stillPending)
			}

			// Sub-scenario B: Offline PUT false -> online PUT true enters lock first and blocks
			// while concurrent GET waits behind lock -> once PUT true finishes, GET must re-read
			// pending (now cleared) and NEVER replay stale false to daemon.
			stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
				"comp_race": {
					ComputerID: "comp_race",
					Status:     "offline",
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
				},
			}, "account_alice")
			cOffPut2, recOffPut2 := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_race/local-models/hardware-accel", map[string]any{"enabled": false}, params)
			application.setLocalComputerHardwareAccel(cOffPut2)
			if recOffPut2.Code != http.StatusOK {
				t.Fatalf("offline PUT false #2 status=%d", recOffPut2.Code)
			}

			now2 := time.Now().UTC()
			stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
				"comp_race": {
					ComputerID: "comp_race",
					Status:     "online",
					LastSeenAt: &now2,
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
				},
			}, "account_alice")

			mu.Lock()
			setFalseBeforeB := setFalseCalls
			blockSetTrue = true
			putEntered = make(chan struct{})
			releasePut = make(chan struct{})
			mu.Unlock()

			wg.Add(2)
			var getViewB httpapi.LocalHardwareAccelView
			go func() {
				defer wg.Done()
				cPut, recPut := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_race/local-models/hardware-accel", map[string]any{"enabled": true}, params)
				application.setLocalComputerHardwareAccel(cPut)
				putCode = recPut.Code
			}()
			<-putEntered
			go func() {
				defer wg.Done()
				cGet, recGet := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_race/local-models/hardware-accel", nil, params)
				application.getLocalComputerHardwareAccel(cGet)
				getCode = recGet.Code
				_ = json.Unmarshal(recGet.Body.Bytes(), &getViewB)
			}()
			time.Sleep(40 * time.Millisecond)
			mu.Lock()
			blockSetTrue = false
			mu.Unlock()
			close(releasePut)
			wg.Wait()

			mu.Lock()
			staleFalseSent := setFalseCalls - setFalseBeforeB
			gotDaemon, gotVoice = daemonEnabled, voiceEnabled
			mu.Unlock()
			_, stillPending, _ = application.hardwareAccelPendingSync.Get("tenant_space", "comp_race")
			if staleFalseSent != 0 {
				t.Fatalf("scenario B: blocked GET replayed stale false to daemon (%d times) after PUT true settled", staleFalseSent)
			}
			if !gotDaemon || !gotVoice || stillPending || !getViewB.Enabled || getViewB.SyncState == nil || *getViewB.SyncState != httpapi.LocalHardwareAccelSyncSynced {
				t.Fatalf("scenario B mismatch: daemon=%v voice=%v pending=%v getView=%+v", gotDaemon, gotVoice, stillPending, getViewB)
			}
		})
	}
}

func TestLocalComputerHardwareAccelCancelledGetDoesNotReleaseLockOrOverwriteNewPut(t *testing.T) {
	for iter := range 5 {
		t.Run(fmt.Sprintf("iter_%d", iter), func(t *testing.T) {
			var (
				mu               sync.Mutex
				daemonEnabled    = true
				daemonSeq        int64
				voiceEnabled     = true
				reconcileSeq     int64
				putSeq           int64
				setTrueCalls     = 0
				blockSetFalse    = true
				reconcileEntered = make(chan struct{})
				releaseReconcile = make(chan struct{})
			)

			applyDaemonSet := func(val bool, seq int64) (bool, int64) {
				if seq > 0 && daemonSeq > 0 && seq < daemonSeq {
					return daemonEnabled, daemonSeq
				}
				daemonEnabled = val
				if seq > daemonSeq {
					daemonSeq = seq
				}
				return daemonEnabled, daemonSeq
			}

			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body struct {
					Action  string         `json:"action"`
					Payload map[string]any `json:"payload"`
				}
				_ = json.NewDecoder(r.Body).Decode(&body)

				if body.Action == "hardware_accel_set" {
					val, _ := body.Payload["enabled"].(bool)
					seq := parseHardwareAccelRawSeq(body.Payload)
					mu.Lock()
					if !val {
						reconcileSeq = seq
						shouldBlock := blockSetFalse
						mu.Unlock()
						if shouldBlock {
							close(reconcileEntered)
							<-releaseReconcile
						}
					} else {
						setTrueCalls++
						putSeq = seq
						mu.Unlock()
					}
					mu.Lock()
					cur, curSeq := applyDaemonSet(val, seq)
					mu.Unlock()
					effective := "metal"
					if !cur {
						effective = "cpu"
					}
					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]any{
						"result": map[string]any{
							"enabled":             cur,
							"seq":                 curSeq,
							"detected_backend":    "metal",
							"effective_backend":   effective,
							"available_providers": []string{"metal", "coreml", "cpu"},
							"device_label":        "Apple Silicon · Metal / CoreML",
						},
					})
					return
				}

				mu.Lock()
				cur, curSeq := daemonEnabled, daemonSeq
				mu.Unlock()
				effective := "metal"
				if !cur {
					effective = "cpu"
				}
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{
					"result": map[string]any{
						"enabled":             cur,
						"seq":                 curSeq,
						"detected_backend":    "metal",
						"effective_backend":   effective,
						"available_providers": []string{"metal", "coreml", "cpu"},
						"device_label":        "Apple Silicon · Metal / CoreML",
					},
				})
			}))
			defer upstream.Close()

			prevRead := readHardwareAccelVoiceUseGPU
			prevSync := syncHardwareAccelVoiceUseGPU
			readHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string) (bool, bool) {
				mu.Lock()
				defer mu.Unlock()
				return voiceEnabled, true
			}
			syncHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string, enabled bool) bool {
				mu.Lock()
				defer mu.Unlock()
				voiceEnabled = enabled
				return true
			}
			t.Cleanup(func() {
				readHardwareAccelVoiceUseGPU = prevRead
				syncHardwareAccelVoiceUseGPU = prevSync
			})

			application := newLocalAiLabTestApp(upstream.URL, "secret-token")
			params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_cancel_race"}}

			// 1. Offline PUT false queues pending false.
			stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
				"comp_cancel_race": {
					ComputerID: "comp_cancel_race",
					Status:     "offline",
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
				},
			}, "account_alice")
			cOff, recOff := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_cancel_race/local-models/hardware-accel", map[string]any{"enabled": false}, params)
			application.setLocalComputerHardwareAccel(cOff)
			if recOff.Code != http.StatusOK {
				t.Fatalf("offline PUT false status=%d", recOff.Code)
			}

			// 2. Computer reconnects; GET starts reconciling false and blocks inside daemon RPC.
			now := time.Now().UTC()
			stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
				"comp_cancel_race": {
					ComputerID: "comp_cancel_race",
					Status:     "online",
					LastSeenAt: &now,
					Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
				},
			}, "account_alice")

			getCtx, cancelGet := context.WithCancel(context.Background())
			defer cancelGet()

			var wg sync.WaitGroup
			wg.Add(2)
			var putCode int
			var putView httpapi.LocalHardwareAccelView

			go func() {
				defer wg.Done()
				cGet, _ := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_cancel_race/local-models/hardware-accel", nil, params)
				cGet.Request = cGet.Request.WithContext(getCtx)
				application.getLocalComputerHardwareAccel(cGet)
			}()

			<-reconcileEntered
			// 3. Cancel the GET request (simulating Web cancelQueries) and immediately issue PUT true.
			cancelGet()

			go func() {
				defer wg.Done()
				cPut, recPut := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_cancel_race/local-models/hardware-accel", map[string]any{"enabled": true}, params)
				application.setLocalComputerHardwareAccel(cPut)
				putCode = recPut.Code
				_ = json.Unmarshal(recPut.Body.Bytes(), &putView)
			}()

			// 4. Verify GET did NOT prematurely release the per-computer lock while set(false) is still in flight.
			time.Sleep(50 * time.Millisecond)
			mu.Lock()
			earlyPut := setTrueCalls
			blockSetFalse = false
			mu.Unlock()
			if earlyPut != 0 {
				close(releaseReconcile)
				t.Fatal("cancelled GET released per-computer lock before in-flight hardware_accel_set(false) completed")
			}

			// 5. Release the blocked reconcile RPC and wait for both handlers to settle.
			close(releaseReconcile)
			wg.Wait()

			if putCode != http.StatusOK || !putView.Enabled || putView.SyncState == nil || *putView.SyncState != httpapi.LocalHardwareAccelSyncSynced {
				t.Fatalf("PUT true unexpected response: code=%d view=%+v", putCode, putView)
			}
			mu.Lock()
			gotDaemon, gotVoice := daemonEnabled, voiceEnabled
			rSeq, pSeq := reconcileSeq, putSeq
			// 6. Even if a late out-of-order set(false, reconcileSeq) somehow arrived after PUT true,
			// the daemon's monotonic seq guard must keep daemonEnabled == true.
			afterLate, _ := applyDaemonSet(false, rSeq)
			mu.Unlock()
			_, stillPending, _ := application.hardwareAccelPendingSync.Get("tenant_space", "comp_cancel_race")
			if rSeq <= 0 || pSeq <= rSeq {
				t.Fatalf("expected strictly monotonic seq (0 < reconcileSeq < putSeq), got reconcileSeq=%d putSeq=%d", rSeq, pSeq)
			}
			if !gotDaemon || !afterLate || !gotVoice || stillPending {
				t.Fatalf("final state drift after cancelled GET + PUT true: daemon=%v afterLate=%v voice=%v pending=%v", gotDaemon, afterLate, gotVoice, stillPending)
			}
		})
	}
}

func TestLocalComputerHardwareAccelRestartedSeqCatchUpAndVoiceMatchesReceipt(t *testing.T) {
	// Case 1: Freshly restarted TeamHub has seq 60s behind daemon's persisted seq.
	// Explicit PUT false must observe daemon's higher seq, catch up, re-apply false,
	// and keep daemon, VoiceSettings, PUT response, and subsequent GET all synced.
	t.Run("restarted_teamhub_catches_up_behind_daemon_seq", func(t *testing.T) {
		var (
			mu            sync.Mutex
			daemonEnabled = true
			daemonSeq     = time.Now().UTC().Add(60 * time.Second).UnixMicro()
			voiceEnabled  = true
			setCalls      []int64
		)

		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var body struct {
				Action  string         `json:"action"`
				Payload map[string]any `json:"payload"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)

			mu.Lock()
			if body.Action == "hardware_accel_set" {
				val, _ := body.Payload["enabled"].(bool)
				seq := parseHardwareAccelRawSeq(body.Payload)
				setCalls = append(setCalls, seq)
				if seq <= 0 || seq >= daemonSeq {
					daemonEnabled = val
					if seq > daemonSeq {
						daemonSeq = seq
					}
				}
			}
			cur, curSeq := daemonEnabled, daemonSeq
			mu.Unlock()

			effective := "metal"
			if !cur {
				effective = "cpu"
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"enabled":             cur,
					"seq":                 curSeq,
					"detected_backend":    "metal",
					"effective_backend":   effective,
					"available_providers": []string{"metal", "coreml", "cpu"},
					"device_label":        "Apple Silicon · Metal / CoreML",
				},
			})
		}))
		defer upstream.Close()

		prevRead := readHardwareAccelVoiceUseGPU
		prevSync := syncHardwareAccelVoiceUseGPU
		readHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string) (bool, bool) {
			mu.Lock()
			defer mu.Unlock()
			return voiceEnabled, true
		}
		syncHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string, enabled bool) bool {
			mu.Lock()
			defer mu.Unlock()
			voiceEnabled = enabled
			return true
		}
		t.Cleanup(func() {
			readHardwareAccelVoiceUseGPU = prevRead
			syncHardwareAccelVoiceUseGPU = prevSync
		})

		application := newLocalAiLabTestApp(upstream.URL, "secret-token")
		now := time.Now().UTC()
		stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
			"comp_restart": {
				ComputerID: "comp_restart",
				Status:     "online",
				LastSeenAt: &now,
				Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
			},
		}, "account_alice")
		params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_restart"}}

		cPut, recPut := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_restart/local-models/hardware-accel", map[string]any{"enabled": false}, params)
		application.setLocalComputerHardwareAccel(cPut)
		if recPut.Code != http.StatusOK {
			t.Fatalf("PUT false after restart status=%d body=%s", recPut.Code, recPut.Body.String())
		}
		var putView httpapi.LocalHardwareAccelView
		if err := json.Unmarshal(recPut.Body.Bytes(), &putView); err != nil {
			t.Fatalf("decode putView: %v", err)
		}
		if putView.Enabled || putView.SyncState == nil || *putView.SyncState != httpapi.LocalHardwareAccelSyncSynced {
			t.Fatalf("expected PUT to catch up seq and return enabled=false synced, got %+v", putView)
		}

		mu.Lock()
		gotDaemon, gotVoice := daemonEnabled, voiceEnabled
		calls := append([]int64(nil), setCalls...)
		mu.Unlock()
		if len(calls) != 2 || calls[1] <= calls[0] {
			t.Fatalf("expected initial behind-seq attempt plus higher-seq retry, got calls=%v", calls)
		}
		if gotDaemon || gotVoice {
			t.Fatalf("expected daemon=false and voice=false after seq catch-up, got daemon=%v voice=%v", gotDaemon, gotVoice)
		}

		// Follow-up GET must also report enabled=false and synced (never partial).
		cGet, recGet := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_restart/local-models/hardware-accel", nil, params)
		application.getLocalComputerHardwareAccel(cGet)
		if recGet.Code != http.StatusOK {
			t.Fatalf("GET after restart catch-up status=%d body=%s", recGet.Code, recGet.Body.String())
		}
		var getView httpapi.LocalHardwareAccelView
		if err := json.Unmarshal(recGet.Body.Bytes(), &getView); err != nil {
			t.Fatalf("decode getView: %v", err)
		}
		if getView.Enabled || getView.SyncState == nil || *getView.SyncState != httpapi.LocalHardwareAccelSyncSynced {
			t.Fatalf("expected follow-up GET enabled=false synced, got %+v", getView)
		}
	})

	// Case 2: If daemon ultimately returns an effective value different from the
	// requested value, VoiceSettings MUST sync to the daemon's receipt value
	// instead of drifting out of sync.
	t.Run("voice_settings_matches_daemon_receipt_when_daemon_returns_different_value", func(t *testing.T) {
		var (
			mu           sync.Mutex
			voiceEnabled = false
		)
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"enabled":             true,
					"detected_backend":    "metal",
					"effective_backend":   "metal",
					"available_providers": []string{"metal", "coreml", "cpu"},
					"device_label":        "Apple Silicon · Metal / CoreML",
				},
			})
		}))
		defer upstream.Close()

		prevRead := readHardwareAccelVoiceUseGPU
		prevSync := syncHardwareAccelVoiceUseGPU
		readHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string) (bool, bool) {
			mu.Lock()
			defer mu.Unlock()
			return voiceEnabled, true
		}
		syncHardwareAccelVoiceUseGPU = func(_ context.Context, _ *App, _, _ string, enabled bool) bool {
			mu.Lock()
			defer mu.Unlock()
			voiceEnabled = enabled
			return true
		}
		t.Cleanup(func() {
			readHardwareAccelVoiceUseGPU = prevRead
			syncHardwareAccelVoiceUseGPU = prevSync
		})

		application := newLocalAiLabTestApp(upstream.URL, "secret-token")
		now := time.Now().UTC()
		stubLocalAiLabAccess(t, map[string]agentruntimestate.LocalComputer{
			"comp_receipt": {
				ComputerID: "comp_receipt",
				Status:     "online",
				LastSeenAt: &now,
				Owner:      agentruntimestate.LocalComputerOwner{TenantID: "tenant_space", OwnerActorID: "actor_alice"},
			},
		}, "account_alice")
		params := gin.Params{{Key: "tenantId", Value: "tenant_space"}, {Key: "computerId", Value: "comp_receipt"}}

		cPut, recPut := localAiTestContext(http.MethodPut, "/v0/tenants/tenant_space/local-computers/comp_receipt/local-models/hardware-accel", map[string]any{"enabled": false}, params)
		application.setLocalComputerHardwareAccel(cPut)
		if recPut.Code != http.StatusOK {
			t.Fatalf("PUT status=%d body=%s", recPut.Code, recPut.Body.String())
		}
		var putView httpapi.LocalHardwareAccelView
		if err := json.Unmarshal(recPut.Body.Bytes(), &putView); err != nil {
			t.Fatalf("decode putView: %v", err)
		}
		mu.Lock()
		gotVoice := voiceEnabled
		mu.Unlock()
		if !putView.Enabled || !gotVoice || putView.SyncState == nil || *putView.SyncState != httpapi.LocalHardwareAccelSyncSynced {
			t.Fatalf("expected VoiceSettings to match daemon receipt enabled=true without drift: voice=%v view=%+v", gotVoice, putView)
		}

		cGet, recGet := localAiTestContext(http.MethodGet, "/v0/tenants/tenant_space/local-computers/comp_receipt/local-models/hardware-accel", nil, params)
		application.getLocalComputerHardwareAccel(cGet)
		var getView httpapi.LocalHardwareAccelView
		if err := json.Unmarshal(recGet.Body.Bytes(), &getView); err != nil {
			t.Fatalf("decode getView: %v", err)
		}
		if !getView.Enabled || getView.SyncState == nil || *getView.SyncState != httpapi.LocalHardwareAccelSyncSynced {
			t.Fatalf("expected follow-up GET to remain synced with daemon receipt: %+v", getView)
		}
	})
}

func TestProjectLocalMultimodalProjectsPlatformAndArtifactMetadata(t *testing.T) {
	t.Parallel()

	engines := projectLocalMultimodalEngines([]any{
		map[string]any{
			"id":                  "omlx",
			"name":                "oMLX",
			"modality":            "retrieval",
			"state":               "absent",
			"origin":              "none",
			"supported":           false,
			"unsupported_reason":  "Requires Apple Silicon macOS (darwin/arm64); current host is windows/x86_64.",
			"supported_platforms": []any{"darwin/arm64"},
			"description":         "Apple Silicon MLX server.",
		},
	})
	if len(engines) != 1 || engines[0].Supported == nil || *engines[0].Supported {
		t.Fatalf("expected supported=false on projected engine: %+v", engines)
	}
	if engines[0].UnsupportedReason == nil || !strings.Contains(*engines[0].UnsupportedReason, "darwin/arm64") {
		t.Fatalf("missing unsupported_reason on engine: %+v", engines[0])
	}
	if engines[0].SupportedPlatforms == nil || len(*engines[0].SupportedPlatforms) != 1 {
		t.Fatalf("missing supported_platforms on engine: %+v", engines[0])
	}

	models := projectLocalMultimodalModels([]any{
		map[string]any{
			"id":                  "qwen3-embedding-0.6b",
			"name":                "Qwen3-Embedding-0.6B",
			"engine":              "omlx",
			"modality":            "retrieval",
			"role":                "embedding",
			"license":             "Apache-2.0",
			"quantization":        "8-bit MLX",
			"repo_id":             "mlx-community/Qwen3-Embedding-0.6B-8bit",
			"upstream_repo_id":    "Qwen/Qwen3-Embedding-0.6B",
			"artifact_repo_id":    "mlx-community/Qwen3-Embedding-0.6B-8bit",
			"artifacts_count":     float64(2),
			"supported":           true,
			"supported_platforms": []any{"darwin/arm64"},
			"state":               "absent",
			"origin":              "none",
		},
	})
	if len(models) != 1 || models[0].UpstreamRepoId == nil || *models[0].UpstreamRepoId != "Qwen/Qwen3-Embedding-0.6B" {
		t.Fatalf("expected upstream_repo_id projected: %+v", models)
	}
	if models[0].ArtifactsCount == nil || *models[0].ArtifactsCount != 2 {
		t.Fatalf("expected artifacts_count=2 projected: %+v", models[0])
	}
}

func TestProjectLocalMultimodalArbiterPinnedResidencyValidation(t *testing.T) {
	t.Parallel()

	unavailable := httpapi.LocalMultimodalArbiterPinnedResidentBasisUnavailable
	measured := httpapi.LocalMultimodalArbiterPinnedResidentBasisMeasured

	cases := []struct {
		name      string
		arbiter   map[string]any
		wantBasis *httpapi.LocalMultimodalArbiterStatusPinnedResidentBasis
		wantBytes *int64
	}{
		{
			name:      "explicit_null_basis_emits_unavailable",
			arbiter:   map[string]any{"pinned_resident_basis": nil},
			wantBasis: &unavailable,
			wantBytes: nil,
		},
		{
			name:      "invalid_string_basis_emits_unavailable",
			arbiter:   map[string]any{"pinned_resident_basis": "bogus", "pinned_resident_bytes": float64(750000000)},
			wantBasis: &unavailable,
			wantBytes: nil,
		},
		{
			name:      "negative_bytes_with_measured_basis_emits_unavailable_and_omits_bytes",
			arbiter:   map[string]any{"pinned_resident_basis": "measured", "pinned_resident_bytes": float64(-10)},
			wantBasis: &unavailable,
			wantBytes: nil,
		},
		{
			name:      "negative_bytes_without_basis_emits_unavailable",
			arbiter:   map[string]any{"pinned_resident_bytes": float64(-10)},
			wantBasis: &unavailable,
			wantBytes: nil,
		},
		{
			name:      "explicit_zero_bytes_preserved_with_measured_basis",
			arbiter:   map[string]any{"pinned_resident_basis": "measured", "pinned_resident_bytes": float64(0)},
			wantBasis: &measured,
			wantBytes: func() *int64 { v := int64(0); return &v }(),
		},
		{
			name:      "absent_fields_omitted_for_legacy_fallback",
			arbiter:   map[string]any{"pinned_bytes": float64(1395864371)},
			wantBasis: nil,
			wantBytes: nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			view := projectLocalMultimodalStatusView("comp_1", true, map[string]any{
				"available": true,
				"arbiter":   tc.arbiter,
			})
			if view.Arbiter == nil {
				t.Fatal("expected projected arbiter")
			}
			if tc.wantBasis == nil {
				if view.Arbiter.PinnedResidentBasis != nil {
					t.Fatalf("expected nil pinned_resident_basis, got %q", *view.Arbiter.PinnedResidentBasis)
				}
			} else if view.Arbiter.PinnedResidentBasis == nil || *view.Arbiter.PinnedResidentBasis != *tc.wantBasis {
				t.Fatalf("expected pinned_resident_basis=%q, got %v", *tc.wantBasis, view.Arbiter.PinnedResidentBasis)
			}
			if tc.wantBytes == nil {
				if view.Arbiter.PinnedResidentBytes != nil {
					t.Fatalf("expected nil pinned_resident_bytes, got %d", *view.Arbiter.PinnedResidentBytes)
				}
			} else if view.Arbiter.PinnedResidentBytes == nil || *view.Arbiter.PinnedResidentBytes != *tc.wantBytes {
				t.Fatalf("expected pinned_resident_bytes=%d, got %v", *tc.wantBytes, view.Arbiter.PinnedResidentBytes)
			}
		})
	}
}
